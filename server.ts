import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { list as listVercelBlobs, put as putVercelBlob } from '@vercel/blob';
import {
  fetchPublicCatalogFromFirestore,
  getVercelBlobAuthOptions,
  getVercelBlobConfig,
  type PublicCatalogPayload,
} from './api/_lib/firebaseRest.js';

interface FirebaseAppletConfig {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId: string;
}

const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
const firebaseConfig: FirebaseAppletConfig = JSON.parse(
  fs.readFileSync(configPath, 'utf8')
);

const BOOTSTRAPPED_ADMIN_EMAILS = new Set([
  'lucasleite255@gmail.com',
  'artchesul@gmail.com',
]);
const PORT = Number(process.env.PORT) || 3000;
const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const ALLOWED_IMAGE_MIMES: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/avif': '.avif',
};

const ALLOWED_VIDEO_MIMES: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-m4v': '.m4v',
};

const MAX_IMAGE_BYTES = 680 * 1024;
const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
const VIDEO_CHUNK_BYTES = 512 * 1024;
const MAX_VIDEO_CHUNKS = 85;

function filenameToMediaId(filename: string): string | null {
  const clean = filename.trim();
  if (!/^[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp|avif|mp4|webm|mov|m4v)$/i.test(clean)) return null;
  const mediaId = clean.toLowerCase().replace(/\./g, '-');
  if (!/^[a-zA-Z0-9_-]{2,64}$/.test(mediaId)) return null;
  return mediaId;
}

async function persistImageToFirestore(params: {
  filename: string;
  mimeType: string;
  body: Buffer;
  uid: string;
  idToken: string;
}): Promise<{ ok: boolean; error?: string }> {
  const mediaId = filenameToMediaId(params.filename);
  if (!mediaId) {
    return { ok: false, error: 'Nome de arquivo inválido para persistência.' };
  }
  const normalizedMime = params.mimeType === 'image/jpg' ? 'image/jpeg' : params.mimeType;
  const base64 = params.body.toString('base64');
  if (base64.length > 920000 || params.body.length > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      error: 'A imagem ficou acima do limite persistente. Tente uma foto menor ou em JPG.',
    };
  }

  const docName = `projects/${firebaseConfig.projectId}/databases/${firebaseConfig.firestoreDatabaseId}/documents/mediaAssets/${mediaId}`;
  const commitUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    firebaseConfig.projectId
  )}/databases/${encodeURIComponent(firebaseConfig.firestoreDatabaseId)}/documents:commit`;

  const res = await fetch(commitUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      writes: [
        {
          update: {
            name: docName,
            fields: {
              id: { stringValue: mediaId },
              filename: { stringValue: params.filename },
              mimeType: { stringValue: normalizedMime },
              mediaType: { stringValue: 'image' },
              dataBase64: { stringValue: base64 },
              chunkCount: { integerValue: '0' },
              size: { integerValue: String(params.body.length) },
              status: { stringValue: 'active' },
              createdBy: { stringValue: params.uid },
            },
          },
          updateTransforms: [
            {
              fieldPath: 'createdAt',
              setToServerValue: 'REQUEST_TIME',
            },
          ],
          currentDocument: { exists: false },
        },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.error('Firestore mediaAssets image persist failed:', res.status, errText);
    return {
      ok: false,
      error: 'Não foi possível salvar a imagem permanentemente no banco de dados.',
    };
  }

  return { ok: true };
}

async function persistVideoToFirestore(params: {
  filename: string;
  mimeType: string;
  body: Buffer;
  uid: string;
  idToken: string;
}): Promise<{ ok: boolean; error?: string }> {
  const mediaId = filenameToMediaId(params.filename);
  if (!mediaId) {
    return { ok: false, error: 'Nome de vídeo inválido para persistência.' };
  }
  if (params.body.length > MAX_VIDEO_BYTES) {
    return {
      ok: false,
      error: 'O vídeo excede o limite de 40 MB para armazenamento permanente.',
    };
  }

  const chunkCount = Math.ceil(params.body.length / VIDEO_CHUNK_BYTES);
  if (chunkCount < 1 || chunkCount > MAX_VIDEO_CHUNKS) {
    return {
      ok: false,
      error: 'O vídeo excede o limite de 40 MB para armazenamento permanente.',
    };
  }

  const baseDocPath = `projects/${firebaseConfig.projectId}/databases/${firebaseConfig.firestoreDatabaseId}/documents/mediaAssets/${mediaId}`;
  const commitUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    firebaseConfig.projectId
  )}/databases/${encodeURIComponent(firebaseConfig.firestoreDatabaseId)}/documents:commit`;

  const CHUNKS_PER_COMMIT = 4;
  for (let start = 0; start < chunkCount; start += CHUNKS_PER_COMMIT) {
    const writes: Array<Record<string, unknown>> = [];
    for (let i = start; i < Math.min(start + CHUNKS_PER_COMMIT, chunkCount); i++) {
      const slice = params.body.subarray(i * VIDEO_CHUNK_BYTES, (i + 1) * VIDEO_CHUNK_BYTES);
      const chunkId = `c${i}`;
      writes.push({
        update: {
          name: `${baseDocPath}/chunks/${chunkId}`,
          fields: {
            id: { stringValue: chunkId },
            mediaId: { stringValue: mediaId },
            index: { integerValue: String(i) },
            dataBase64: { stringValue: slice.toString('base64') },
            status: { stringValue: 'active' },
            createdBy: { stringValue: params.uid },
          },
        },
        updateTransforms: [
          {
            fieldPath: 'createdAt',
            setToServerValue: 'REQUEST_TIME',
          },
        ],
        currentDocument: { exists: false },
      });
    }

    const chunkRes = await fetch(commitUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ writes }),
    });

    if (!chunkRes.ok) {
      const errText = await chunkRes.text().catch(() => '');
      console.error('Firestore mediaChunks persist failed:', chunkRes.status, errText);
      return {
        ok: false,
        error: 'Não foi possível salvar o vídeo permanentemente no banco de dados.',
      };
    }
  }

  const manifestRes = await fetch(commitUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      writes: [
        {
          update: {
            name: baseDocPath,
            fields: {
              id: { stringValue: mediaId },
              filename: { stringValue: params.filename },
              mimeType: { stringValue: params.mimeType },
              mediaType: { stringValue: 'video' },
              dataBase64: { stringValue: '' },
              chunkCount: { integerValue: String(chunkCount) },
              size: { integerValue: String(params.body.length) },
              status: { stringValue: 'active' },
              createdBy: { stringValue: params.uid },
            },
          },
          updateTransforms: [
            {
              fieldPath: 'createdAt',
              setToServerValue: 'REQUEST_TIME',
            },
          ],
          currentDocument: { exists: false },
        },
      ],
    }),
  });

  if (!manifestRes.ok) {
    const errText = await manifestRes.text().catch(() => '');
    console.error('Firestore mediaAssets video manifest persist failed:', manifestRes.status, errText);
    return {
      ok: false,
      error: 'Não foi possível registrar o vídeo permanentemente no banco de dados.',
    };
  }

  return { ok: true };
}

type RestoreMediaResult =
  | { status: 'ok'; path: string }
  | { status: 'not_found' }
  | { status: 'transient_error' };

const restoringUploads = new Map<string, Promise<RestoreMediaResult>>();
const missingMediaCache = new Map<string, number>();
const MISSING_MEDIA_TTL_MS = 10 * 60 * 1000;
const MAX_CONCURRENT_RESTORES = 3;
let activeRestores = 0;
const restoreQueue: Array<() => void> = [];
let serverDailyQuotaCooldownUntil = 0;

async function runWithRestoreQueue<T>(task: () => Promise<T>): Promise<T> {
  if (activeRestores >= MAX_CONCURRENT_RESTORES) {
    await new Promise<void>((resolve) => {
      restoreQueue.push(resolve);
    });
  }
  activeRestores += 1;
  try {
    return await task();
  } finally {
    activeRestores -= 1;
    const next = restoreQueue.shift();
    if (next) next();
  }
}

async function fetchFirestoreDocWithBackoff(url: string): Promise<{
  status: number;
  json?: unknown;
  isDailyQuota?: boolean;
}> {
  const delays = [400, 1000, 2200];
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    const res = await fetch(url);
    if (res.ok) {
      return { status: res.status, json: await res.json() };
    }
    if (res.status === 404 || res.status === 403) {
      return { status: res.status };
    }
    if (res.status === 429 || res.status === 503) {
      const bodyText = await res.text().catch(() => '');
      if (bodyText.includes('Free daily read units')) {
        serverDailyQuotaCooldownUntil = Date.now() + 30 * 1000;
        return { status: 429, isDailyQuota: true };
      }
      if (attempt < delays.length) {
        await new Promise((r) => setTimeout(r, delays[attempt]));
        continue;
      }
      return { status: res.status };
    }
    return { status: res.status };
  }
  return { status: 503 };
}

async function restoreMediaFileFromFirestoreDetailed(
  filename: string
): Promise<RestoreMediaResult> {
  const mediaId = filenameToMediaId(filename);
  if (!mediaId) return { status: 'not_found' };

  const targetPath = path.join(UPLOADS_DIR, filename);
  if (fs.existsSync(targetPath)) {
    return { status: 'ok', path: targetPath };
  }

  const cachedMissingAt = missingMediaCache.get(filename);
  if (cachedMissingAt && Date.now() - cachedMissingAt < MISSING_MEDIA_TTL_MS) {
    return { status: 'not_found' };
  }

  if (Date.now() < serverDailyQuotaCooldownUntil) {
    return { status: 'transient_error' };
  }

  const existingPromise = restoringUploads.get(filename);
  if (existingPromise) {
    return existingPromise;
  }

  const restorePromise = runWithRestoreQueue(async (): Promise<RestoreMediaResult> => {
    if (fs.existsSync(targetPath)) {
      return { status: 'ok', path: targetPath };
    }
    if (Date.now() < serverDailyQuotaCooldownUntil) {
      return { status: 'transient_error' };
    }

    const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      firebaseConfig.projectId
    )}/databases/${encodeURIComponent(
      firebaseConfig.firestoreDatabaseId
    )}/documents/mediaAssets/${encodeURIComponent(mediaId)}`;

    try {
      const docResult = await fetchFirestoreDocWithBackoff(baseUrl);
      if (docResult.status === 404 || docResult.status === 403) {
        missingMediaCache.set(filename, Date.now());
        return { status: 'not_found' };
      }
      if (docResult.status !== 200 || !docResult.json) {
        return { status: 'transient_error' };
      }

      const data = docResult.json as {
        fields?: {
          status?: { stringValue?: string };
          mimeType?: { stringValue?: string };
          dataBase64?: { stringValue?: string };
          chunkCount?: { integerValue?: string };
        };
      };
      const f = data.fields;
      if (!f || f.status?.stringValue !== 'active') {
        missingMediaCache.set(filename, Date.now());
        return { status: 'not_found' };
      }

      const chunkCount = Number(f.chunkCount?.integerValue || '0');
      let finalBuffer: Buffer;

      if (chunkCount > 0) {
        const buffers: Buffer[] = new Array(chunkCount);
        const FETCH_BATCH = 4;
        for (let start = 0; start < chunkCount; start += FETCH_BATCH) {
          const indices: number[] = [];
          for (let i = start; i < Math.min(start + FETCH_BATCH, chunkCount); i++) {
            indices.push(i);
          }
          const fetched = await Promise.all(
            indices.map(async (idx) => {
              const chunkResult = await fetchFirestoreDocWithBackoff(`${baseUrl}/chunks/c${idx}`);
              if (chunkResult.status === 404 || chunkResult.status === 403) {
                return { status: 'not_found' as const };
              }
              if (chunkResult.status !== 200 || !chunkResult.json) {
                return { status: 'transient_error' as const };
              }
              const chunkData = chunkResult.json as {
                fields?: {
                  status?: { stringValue?: string };
                  dataBase64?: { stringValue?: string };
                };
              };
              const cf = chunkData.fields;
              if (!cf || cf.status?.stringValue !== 'active' || !cf.dataBase64?.stringValue) {
                return { status: 'not_found' as const };
              }
              return { status: 'ok' as const, buf: Buffer.from(cf.dataBase64.stringValue, 'base64') };
            })
          );
          for (let j = 0; j < indices.length; j++) {
            const item = fetched[j];
            if (item.status !== 'ok') {
              return { status: item.status };
            }
            buffers[indices[j]] = item.buf;
          }
        }
        finalBuffer = Buffer.concat(buffers);
      } else if (f.dataBase64?.stringValue) {
        finalBuffer = Buffer.from(f.dataBase64.stringValue, 'base64');
      } else {
        missingMediaCache.set(filename, Date.now());
        return { status: 'not_found' };
      }

      if (finalBuffer.length === 0) {
        return { status: 'not_found' };
      }

      const tmpPath = `${targetPath}.tmp-${crypto.randomUUID().slice(0, 8)}`;
      await fs.promises.writeFile(tmpPath, finalBuffer);
      await fs.promises.rename(tmpPath, targetPath);
      missingMediaCache.delete(filename);
      return { status: 'ok', path: targetPath };
    } catch (err) {
      console.error('Failed to restore media from Firestore:', filename, err);
      return { status: 'transient_error' };
    }
  }).finally(() => {
    restoringUploads.delete(filename);
  });

  restoringUploads.set(filename, restorePromise);
  return restorePromise;
}

async function restoreMediaFileFromFirestore(filename: string): Promise<string | null> {
  const result = await restoreMediaFileFromFirestoreDetailed(filename);
  return result.status === 'ok' ? result.path : null;
}

async function listFirestoreMediaAssets(
  idToken: string
): Promise<Array<{ filename: string; mediaType: 'image' | 'video'; mtimeMs: number }>> {
  const queryUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    firebaseConfig.projectId
  )}/databases/${encodeURIComponent(firebaseConfig.firestoreDatabaseId)}/documents:runQuery`;

  try {
    const res = await fetch(queryUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          select: {
            fields: [
              { fieldPath: 'filename' },
              { fieldPath: 'mediaType' },
              { fieldPath: 'mimeType' },
              { fieldPath: 'createdAt' },
            ],
          },
          from: [{ collectionId: 'mediaAssets' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'status' },
              op: 'EQUAL',
              value: { stringValue: 'active' },
            },
          },
        },
      }),
    });
    if (!res.ok) return [];
    const rows = (await res.json()) as Array<{
      document?: {
        fields?: {
          filename?: { stringValue?: string };
          mediaType?: { stringValue?: string };
          mimeType?: { stringValue?: string };
          createdAt?: { timestampValue?: string };
        };
      };
    }>;
    const out: Array<{ filename: string; mediaType: 'image' | 'video'; mtimeMs: number }> = [];
    for (const row of rows) {
      const fn = row.document?.fields?.filename?.stringValue;
      if (!fn) continue;
      const declaredType = row.document?.fields?.mediaType?.stringValue;
      const mimeType = row.document?.fields?.mimeType?.stringValue || '';
      const isVid =
        declaredType === 'video' ||
        mimeType.startsWith('video/') ||
        /\.(mp4|webm|mov|m4v)$/i.test(fn);
      const ts = row.document?.fields?.createdAt?.timestampValue;
      const mtimeMs = ts ? Date.parse(ts) || 0 : 0;
      out.push({ filename: fn, mediaType: isVid ? 'video' : 'image', mtimeMs });
    }
    return out;
  } catch {
    return [];
  }
}

async function verifyAdminToken(authHeader: string | undefined): Promise<{
  ok: boolean;
  uid?: string;
  idToken?: string;
  reason?: string;
}> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { ok: false, reason: 'Token de autenticação ausente.' };
  }

  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken) {
    return { ok: false, reason: 'Token inválido.' };
  }

  const lookupRes = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseConfig.apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    }
  );

  if (!lookupRes.ok) {
    return { ok: false, reason: 'Sessão expirada ou inválida. Faça login novamente.' };
  }

  const lookupData = (await lookupRes.json()) as {
    users?: Array<{ localId?: string; email?: string; emailVerified?: boolean }>;
  };
  const user = lookupData.users?.[0];
  if (!user?.localId || !user.emailVerified) {
    return {
      ok: false,
      reason: 'E-mail da conta ainda não verificado. Confirme seu e-mail antes de enviar arquivos.',
    };
  }

  if (user.email && BOOTSTRAPPED_ADMIN_EMAILS.has(user.email.toLowerCase())) {
    return { ok: true, uid: user.localId, idToken };
  }

  const adminDocUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    firebaseConfig.projectId
  )}/databases/${encodeURIComponent(firebaseConfig.firestoreDatabaseId)}/documents/admins/${encodeURIComponent(
    user.localId
  )}`;

  const adminRes = await fetch(adminDocUrl, {
    headers: { Authorization: `Bearer ${idToken}` },
  });

  if (!adminRes.ok) {
    return { ok: false, reason: 'Permissão administrativa necessária para enviar arquivos.' };
  }

  const adminDoc = (await adminRes.json()) as {
    fields?: { role?: { stringValue?: string } };
  };

  if (adminDoc.fields?.role?.stringValue !== 'admin') {
    return { ok: false, reason: 'Permissão administrativa necessária para enviar arquivos.' };
  }

  return { ok: true, uid: user.localId, idToken };
}

interface ProductShareMeta {
  id: string;
  name: string;
  brand: string;
  cover: string;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function loadBaseProductsMeta(): Map<string, ProductShareMeta> {
  const map = new Map<string, ProductShareMeta>();
  try {
    const catalogPath = path.resolve(process.cwd(), 'src', 'data', 'catalog.ts');
    if (!fs.existsSync(catalogPath)) return map;
    const raw = fs.readFileSync(catalogPath, 'utf8');
    const startIdx = raw.indexOf('export const PRODUCTS');
    const endIdx = raw.indexOf('export function', startIdx > 0 ? startIdx : 0);
    const slice = startIdx >= 0 ? raw.slice(startIdx, endIdx > startIdx ? endIdx : undefined) : raw;

    const entryRegex = /\{\s*id:\s*'([^']+)'([\s\S]*?)\n\s*\},/g;
    let match: RegExpExecArray | null;
    while ((match = entryRegex.exec(slice)) !== null) {
      const id = match[1];
      const body = match[2];
      const nameMatch = body.match(/name:\s*'((?:\\'|[^'])*)'/);
      const brandMatch = body.match(/brand:\s*'((?:\\'|[^'])*)'/);
      const coverMatch = body.match(/cover:\s*'((?:\\'|[^'])*)'/);
      const firstImageMatch = body.match(/images:\s*\[\s*'((?:\\'|[^'])*)'/);
      const name = (nameMatch?.[1] || '').replace(/\\'/g, "'");
      const brand = (brandMatch?.[1] || '').replace(/\\'/g, "'");
      const cover = (coverMatch?.[1] || firstImageMatch?.[1] || '').replace(/\\'/g, "'");
      if (id && name && cover) {
        map.set(id, { id, name, brand, cover });
      }
    }
  } catch {
    // Non-fatal fallback if source catalog is unavailable
  }
  return map;
}

const BASE_PRODUCTS_META = loadBaseProductsMeta();

async function resolveProductShareMeta(productId: string): Promise<ProductShareMeta | null> {
  if (!/^[a-zA-Z0-9_-]{2,64}$/.test(productId)) return null;

  try {
    const docUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      firebaseConfig.projectId
    )}/databases/${encodeURIComponent(
      firebaseConfig.firestoreDatabaseId
    )}/documents/products/${encodeURIComponent(productId)}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(docUrl, { signal: controller.signal }).finally(() =>
      clearTimeout(timer)
    );

    if (res.ok) {
      const data = (await res.json()) as {
        fields?: {
          status?: { stringValue?: string };
          name?: { stringValue?: string };
          brand?: { stringValue?: string };
          cover?: { stringValue?: string };
          images?: { arrayValue?: { values?: Array<{ stringValue?: string }> } };
        };
      };
      const f = data.fields;
      if (f && f.status?.stringValue === 'active') {
        const cover =
          f.cover?.stringValue ||
          f.images?.arrayValue?.values?.[0]?.stringValue ||
          '';
        if (f.name?.stringValue && cover) {
          return {
            id: productId,
            name: f.name.stringValue,
            brand: f.brand?.stringValue || '',
            cover,
          };
        }
      }
    }
  } catch {
    // Fall back to static base catalog metadata
  }

  return BASE_PRODUCTS_META.get(productId) || null;
}

function getRequestOrigin(req: Request): string {
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto =
    typeof protoHeader === 'string' && protoHeader.trim()
      ? protoHeader.split(',')[0].trim()
      : req.protocol || 'https';
  const hostHeader = req.headers['x-forwarded-host'] || req.get('host') || '';
  const host = typeof hostHeader === 'string' ? hostHeader.split(',')[0].trim() : '';
  return host ? `${proto}://${host}` : '';
}

function injectProductMetaHtml(
  html: string,
  meta: ProductShareMeta,
  origin: string,
  requestPath: string
): string {
  const title = `${meta.name} | Artchê`;
  const description = `${meta.brand || 'Seleção Artchê'} · Ref. ${meta.id}. Consulte tamanhos, cores, valor e disponibilidade na Artchê pelo WhatsApp.`;
  const imageUrl = /^https?:\/\//i.test(meta.cover)
    ? meta.cover
    : origin
      ? `${origin}${meta.cover.startsWith('/') ? meta.cover : `/${meta.cover}`}`
      : meta.cover;
  const pageUrl = origin ? `${origin}${requestPath}` : requestPath;

  const escapedTitle = escapeHtmlAttr(title);
  const escapedDesc = escapeHtmlAttr(description);
  const escapedImg = escapeHtmlAttr(imageUrl);
  const escapedName = escapeHtmlAttr(meta.name);
  const escapedUrl = escapeHtmlAttr(pageUrl);

  let updated = html
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapedTitle}</title>`)
    .replace(
      /<meta\s+name="description"[\s\S]*?\/?>/i,
      `<meta name="description" content="${escapedDesc}" />`
    )
    .replace(
      /<meta\s+property="og:title"[\s\S]*?\/?>/i,
      `<meta property="og:title" content="${escapedTitle}" />`
    )
    .replace(
      /<meta\s+property="og:description"[\s\S]*?\/?>/i,
      `<meta property="og:description" content="${escapedDesc}" />`
    )
    .replace(
      /<meta\s+property="og:type"[\s\S]*?\/?>/i,
      `<meta property="og:type" content="product" />`
    );

  const extraTags = [
    `<meta property="og:url" content="${escapedUrl}" />`,
    `<meta property="og:image" content="${escapedImg}" />`,
    `<meta property="og:image:secure_url" content="${escapedImg}" />`,
    `<meta property="og:image:alt" content="${escapedName}" />`,
    `<meta name="twitter:title" content="${escapedTitle}" />`,
    `<meta name="twitter:description" content="${escapedDesc}" />`,
    `<meta name="twitter:image" content="${escapedImg}" />`,
  ].join('\n    ');

  return updated.replace('</head>', `    ${extraTags}\n  </head>`);
}

const EXT_TO_IMAGE_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
};

const MAX_AI_IMAGE_BYTES = 5 * 1024 * 1024;

function isBlockedIpAddress(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (normalized.startsWith('::ffff:')) {
    return isBlockedIpAddress(normalized.slice(7));
  }
  const version = net.isIP(normalized);
  if (version === 4) {
    const parts = normalized.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(normalized)) return true;
    if (normalized.startsWith('ff')) return true;
    return false;
  }
  return true;
}

async function loadImageForAiTitle(
  rawUrl: string
): Promise<{ ok: true; dataBase64: string; mimeType: string } | { ok: false; error: string }> {
  const url = rawUrl.trim();
  if (!url || url.length > 1000) {
    return { ok: false, error: 'Informe uma foto válida da peça para gerar o título.' };
  }

  if (url.startsWith('/uploads/')) {
    const filename = url.slice('/uploads/'.length);
    if (!filenameToMediaId(filename)) {
      return { ok: false, error: 'Nome de imagem inválido em /uploads/.' };
    }
    const ext = path.extname(filename).toLowerCase();
    const mimeType = EXT_TO_IMAGE_MIME[ext];
    if (!mimeType) {
      return { ok: false, error: 'Use uma foto (JPG, PNG, WebP ou AVIF) para gerar o título.' };
    }

    const resolved = path.resolve(UPLOADS_DIR, filename);
    if (!resolved.startsWith(UPLOADS_DIR + path.sep)) {
      return { ok: false, error: 'Caminho de imagem não permitido.' };
    }

    let filePath: string | null = fs.existsSync(resolved) ? resolved : null;
    if (!filePath) {
      filePath = await restoreMediaFileFromFirestore(filename);
    }
    if (!filePath || !fs.existsSync(filePath)) {
      return { ok: false, error: 'A foto selecionada não foi encontrada no servidor.' };
    }

    const stat = await fs.promises.stat(filePath);
    if (stat.size <= 0 || stat.size > MAX_AI_IMAGE_BYTES) {
      return { ok: false, error: 'A imagem excede o limite de 5 MB para análise.' };
    }

    const buffer = await fs.promises.readFile(filePath);
    return { ok: true, dataBase64: buffer.toString('base64'), mimeType };
  }

  if (url.startsWith('/assets/')) {
    const relPath = url.slice('/assets/'.length).replace(/^\/+/, '');
    if (!relPath || relPath.includes('\0')) {
      return { ok: false, error: 'Caminho de imagem inválido no acervo.' };
    }
    const ext = path.extname(relPath).toLowerCase();
    const mimeType = EXT_TO_IMAGE_MIME[ext];
    if (!mimeType) {
      return { ok: false, error: 'Formato de imagem não suportado para gerar o título.' };
    }

    const candidateBases = [
      path.resolve(process.cwd(), 'public', 'assets'),
      path.resolve(process.cwd(), 'dist', 'assets'),
    ];
    for (const baseDir of candidateBases) {
      const resolved = path.resolve(baseDir, relPath);
      if (!resolved.startsWith(baseDir + path.sep)) {
        continue;
      }
      if (fs.existsSync(resolved)) {
        const stat = await fs.promises.stat(resolved);
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_AI_IMAGE_BYTES) {
          return { ok: false, error: 'A imagem do acervo é inválida ou maior que 5 MB.' };
        }
        const buffer = await fs.promises.readFile(resolved);
        return { ok: true, dataBase64: buffer.toString('base64'), mimeType };
      }
    }
    return { ok: false, error: 'A foto informada não foi encontrada no acervo do site.' };
  }

  if (url.startsWith('https://')) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, error: 'URL da foto inválida.' };
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return { ok: false, error: 'Use apenas links públicos HTTPS para a foto.' };
    }
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !hostname ||
      hostname === 'localhost' ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal')
    ) {
      return { ok: false, error: 'Endereço de imagem externo não permitido.' };
    }

    if (net.isIP(hostname)) {
      if (isBlockedIpAddress(hostname)) {
        return { ok: false, error: 'Endereço de imagem externo não permitido.' };
      }
    } else {
      let records: Array<{ address: string }>;
      try {
        records = await dns.lookup(hostname, { all: true });
      } catch {
        return { ok: false, error: 'Não foi possível localizar o servidor da imagem informada.' };
      }
      if (records.length === 0 || records.some((r) => isBlockedIpAddress(r.address))) {
        return { ok: false, error: 'Endereço de imagem externo não permitido.' };
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(parsed.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        return {
          ok: false,
          error: 'Use o link direto da imagem (sem redirecionamento) ou envie a foto do dispositivo.',
        };
      }
      if (!response.ok) {
        return { ok: false, error: 'Não foi possível baixar a imagem pela URL informada.' };
      }
      const rawType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const normalizedMime = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
      if (!(normalizedMime in ALLOWED_IMAGE_MIMES)) {
        return { ok: false, error: 'A URL informada não aponta para uma imagem suportada.' };
      }
      const declaredLen = Number(response.headers.get('content-length') || '0');
      if (declaredLen > MAX_AI_IMAGE_BYTES) {
        return { ok: false, error: 'A imagem externa excede o limite de 5 MB.' };
      }
      const arrayBuf = await response.arrayBuffer();
      if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_AI_IMAGE_BYTES) {
        return { ok: false, error: 'A imagem externa é vazia ou excede o limite de 5 MB.' };
      }
      return {
        ok: true,
        dataBase64: Buffer.from(arrayBuf).toString('base64'),
        mimeType: normalizedMime,
      };
    } catch {
      return { ok: false, error: 'Tempo esgotado ou falha ao ler a imagem pela URL informada.' };
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, error: 'Envie uma foto da peça antes de gerar o título.' };
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function startServer() {
  const app = express();
  app.set('trust proxy', true);

  app.get('/api/health', (_req: Request, res: Response) => {
    const blobCfg = getVercelBlobConfig();
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      ok: true,
      uploads: true,
      blobEnabled: blobCfg.enabled,
      blobMode: blobCfg.mode,
      catalogCdn: true,
    });
  });

  let cachedServerCatalog: PublicCatalogPayload | null = null;
  let cachedServerCatalogAt = 0;
  const SERVER_CATALOG_FRESH_MS = 60 * 1000;
  const CATALOG_CDN_HEADER = 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400';

  app.get('/api/catalog', async (_req: Request, res: Response) => {
    if (cachedServerCatalog && Date.now() - cachedServerCatalogAt < SERVER_CATALOG_FRESH_MS) {
      res.setHeader('Cache-Control', CATALOG_CDN_HEADER);
      res.status(200).json(cachedServerCatalog);
      return;
    }

    const result = await fetchPublicCatalogFromFirestore();
    if (result.ok) {
      cachedServerCatalog = result.payload;
      cachedServerCatalogAt = Date.now();
      res.setHeader('Cache-Control', CATALOG_CDN_HEADER);
      res.status(200).json(result.payload);
      return;
    }

    if (cachedServerCatalog) {
      res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=120, stale-while-revalidate=86400');
      res.setHeader('X-Catalog-Stale', '1');
      res.status(200).json(cachedServerCatalog);
      return;
    }

    const isQuota = result.status === 429 || result.message.includes('Quota exceeded');
    res.setHeader('Cache-Control', 'no-store');
    res.status(isQuota ? 429 : 503).json({
      error: isQuota
        ? 'Cota diária do banco de dados excedida.'
        : 'Não foi possível carregar o catálogo no momento.',
      quotaExceeded: isQuota,
    });
  });

  app.use(
    '/uploads',
    express.static(UPLOADS_DIR, {
      maxAge: '365d',
      immutable: true,
      acceptRanges: true,
      setHeaders: (res, filePath) => {
        const lower = filePath.toLowerCase();
        if (lower.endsWith('.mov') || lower.endsWith('.m4v')) {
          res.setHeader('Content-Type', 'video/mp4');
        }
      },
    })
  );
  app.get('/uploads/:filename', async (req: Request, res: Response) => {
    const filename = String(req.params.filename || '').trim();
    const restored = await restoreMediaFileFromFirestoreDetailed(filename);
    if (restored.status === 'transient_error') {
      res.status(503).set('Retry-After', '5').end();
      return;
    }
    if (restored.status !== 'ok') {
      res.status(404).end();
      return;
    }

    const lower = filename.toLowerCase();
    res.sendFile(restored.path, {
      maxAge: '365d',
      immutable: true,
      acceptRanges: true,
      headers:
        lower.endsWith('.mov') || lower.endsWith('.m4v')
          ? { 'Content-Type': 'video/mp4' }
          : undefined,
    });
  });
  app.use('/uploads', (_req: Request, res: Response) => {
    res.status(404).end();
  });

  app.post(
    '/api/media/upload',
    express.raw({ type: ['image/*', 'video/*'], limit: '44mb' }),
    async (req: Request, res: Response) => {
      try {
        const authCheck = await verifyAdminToken(req.headers.authorization);
        if (!authCheck.ok || !authCheck.uid || !authCheck.idToken) {
          res.status(401).json({ error: authCheck.reason || 'Não autorizado.' });
          return;
        }

        const rawContentType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const isImage = rawContentType in ALLOWED_IMAGE_MIMES;
        const isVideo = rawContentType in ALLOWED_VIDEO_MIMES;

        if (!isImage && !isVideo) {
          res.status(400).json({
            error:
              'Formato não suportado. Use imagens (JPG, PNG, WebP, AVIF) ou vídeos (MP4, WebM, MOV, M4V).',
          });
          return;
        }

        const body = req.body;
        if (!Buffer.isBuffer(body) || body.length === 0) {
          res.status(400).json({ error: 'Arquivo vazio ou não recebido.' });
          return;
        }

        if (isImage && body.length > MAX_IMAGE_BYTES) {
          res.status(413).json({
            error: 'A imagem excede o limite de armazenamento permanente. Tente uma foto menor.',
          });
          return;
        }

        if (isVideo && body.length > MAX_VIDEO_BYTES) {
          res.status(413).json({
            error:
              'O vídeo excede o limite de 40 MB para armazenamento permanente. Envie um vídeo MP4 de até 40 MB.',
          });
          return;
        }

        const ext = isImage
          ? ALLOWED_IMAGE_MIMES[rawContentType]
          : ALLOWED_VIDEO_MIMES[rawContentType];
        const prefix = isVideo ? 'video' : 'foto';
        const filename = `${prefix}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}${ext}`;
        const normalizedMime = rawContentType === 'image/jpg' ? 'image/jpeg' : rawContentType;

        // Option 1: Store media directly in Vercel Blob CDN (zero Firestore reads/writes) when configured
        const blobCfg = getVercelBlobConfig();
        if (blobCfg.enabled) {
          const uploaded = await putVercelBlob(`artche-media/${filename}`, body, {
            access: 'public',
            addRandomSuffix: false,
            contentType: normalizedMime,
            cacheControlMaxAge: 31536000,
            ...getVercelBlobAuthOptions(blobCfg),
          });
          res.status(201).json({
            url: uploaded.url,
            mediaType: isVideo ? 'video' : 'image',
            mimeType: normalizedMime,
            size: body.length,
          });
          return;
        }

        const targetPath = path.join(UPLOADS_DIR, filename);

        if (isImage) {
          const persisted = await persistImageToFirestore({
            filename,
            mimeType: rawContentType,
            body,
            uid: authCheck.uid,
            idToken: authCheck.idToken,
          });
          if (!persisted.ok) {
            res.status(500).json({
              error: persisted.error || 'Não foi possível salvar a imagem permanentemente.',
            });
            return;
          }
        } else if (isVideo) {
          const persisted = await persistVideoToFirestore({
            filename,
            mimeType: rawContentType,
            body,
            uid: authCheck.uid,
            idToken: authCheck.idToken,
          });
          if (!persisted.ok) {
            res.status(500).json({
              error: persisted.error || 'Não foi possível salvar o vídeo permanentemente.',
            });
            return;
          }
        }

        await fs.promises.writeFile(targetPath, body);

        res.status(201).json({
          url: `/uploads/${filename}`,
          mediaType: isVideo ? 'video' : 'image',
          mimeType: normalizedMime,
          size: body.length,
        });
      } catch (err) {
        console.error('Upload error:', err);
        res.status(500).json({ error: 'Erro interno ao salvar o arquivo enviado.' });
      }
    }
  );

  app.get('/api/media/library', async (req: Request, res: Response) => {
    try {
      const authCheck = await verifyAdminToken(req.headers.authorization);
      if (!authCheck.ok) {
        res.status(401).json({ error: authCheck.reason || 'Não autorizado.' });
        return;
      }

      const imageExts = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif']);
      const videoExts = new Set(['.mp4', '.webm', '.mov', '.m4v']);
      const ignoredSubdirs = new Set(['aistudio', 'brands']);
      const ignoredFiles = new Set(['artche-logo.png']);

      const items: Array<{
        url: string;
        filename: string;
        folder: string;
        mediaType: 'image' | 'video';
        mtimeMs: number;
      }> = [];
      const seenUrls = new Set<string>();

      const scanDir = async (dirPath: string, urlPrefix: string, topFolder: string) => {
        if (!fs.existsSync(dirPath)) return;
        const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue;
          const fullPath = path.join(dirPath, entry.name);
          if (entry.isDirectory()) {
            if (urlPrefix === '/assets' && ignoredSubdirs.has(entry.name)) continue;
            const nextFolder = topFolder === 'assets' ? entry.name : topFolder;
            await scanDir(fullPath, `${urlPrefix}/${entry.name}`, nextFolder);
          } else if (entry.isFile()) {
            const lower = entry.name.toLowerCase();
            if (ignoredFiles.has(lower)) continue;
            const ext = path.extname(lower);
            const isImg = imageExts.has(ext);
            const isVid = videoExts.has(ext);
            if (!isImg && !isVid) continue;
            const url = `${urlPrefix}/${entry.name}`;
            if (seenUrls.has(url)) continue;
            seenUrls.add(url);
            const stat = await fs.promises.stat(fullPath).catch(() => null);
            items.push({
              url,
              filename: entry.name,
              folder: topFolder,
              mediaType: isVid ? 'video' : 'image',
              mtimeMs: stat?.mtimeMs || 0,
            });
          }
        }
      };

      const libraryBlobCfg = getVercelBlobConfig();
      if (libraryBlobCfg.enabled) {
        try {
          const blobListing = await listVercelBlobs({
            prefix: 'artche-media/',
            limit: 250,
            ...getVercelBlobAuthOptions(libraryBlobCfg),
          });
          for (const blob of blobListing.blobs) {
            const filename = blob.pathname.replace(/^artche-media\//, '');
            if (!filename || filename.includes('/') || seenUrls.has(blob.url)) continue;
            seenUrls.add(blob.url);
            const isVid = /\.(mp4|webm|mov|m4v)$/i.test(filename);
            items.push({
              url: blob.url,
              filename,
              folder: 'cdn',
              mediaType: isVid ? 'video' : 'image',
              mtimeMs: blob.uploadedAt ? new Date(blob.uploadedAt).getTime() : 0,
            });
          }
        } catch (err) {
          console.error('Vercel Blob list error in Express:', err);
        }
      }

      await scanDir(UPLOADS_DIR, '/uploads', 'uploads');

      if (authCheck.idToken) {
        const persistedAssets = await listFirestoreMediaAssets(authCheck.idToken);
        for (const asset of persistedAssets) {
          const url = `/uploads/${asset.filename}`;
          if (seenUrls.has(url)) continue;
          seenUrls.add(url);
          items.push({
            url,
            filename: asset.filename,
            folder: 'uploads',
            mediaType: asset.mediaType,
            mtimeMs: asset.mtimeMs,
          });
        }
      }

      const publicAssetsDir = path.resolve(process.cwd(), 'public', 'assets');
      const distAssetsDir = path.resolve(process.cwd(), 'dist', 'assets');
      if (fs.existsSync(publicAssetsDir)) {
        await scanDir(publicAssetsDir, '/assets', 'assets');
      } else if (fs.existsSync(distAssetsDir)) {
        await scanDir(distAssetsDir, '/assets', 'assets');
      }

      items.sort((a, b) => {
        if (a.folder === 'uploads' && b.folder !== 'uploads') return -1;
        if (b.folder === 'uploads' && a.folder !== 'uploads') return 1;
        if (a.folder === 'uploads' && b.folder === 'uploads') return b.mtimeMs - a.mtimeMs;
        return a.url.localeCompare(b.url, 'pt-BR');
      });

      res.status(200).json({
        items: items.map(({ url, filename, folder, mediaType }) => ({
          url,
          filename,
          folder,
          mediaType,
        })),
      });
    } catch (err) {
      console.error('Media library list error:', err);
      res.status(500).json({ error: 'Erro ao listar imagens do acervo.' });
    }
  });

  app.post(
    '/api/ai/generate-product-title',
    express.json({ limit: '64kb' }),
    async (req: Request, res: Response) => {
      try {
        const authCheck = await verifyAdminToken(req.headers.authorization);
        if (!authCheck.ok) {
          res.status(401).json({ error: authCheck.reason || 'Não autorizado.' });
          return;
        }

        const ai = getGeminiClient();
        if (!ai) {
          res.status(503).json({
            error:
              'A chave da API Gemini não está configurada. Verifique GEMINI_API_KEY em Settings > Secrets.',
          });
          return;
        }

        const body = (req.body || {}) as {
          imageUrl?: unknown;
          brand?: unknown;
          categories?: unknown;
        };

        const imageUrl = typeof body.imageUrl === 'string' ? body.imageUrl.trim() : '';
        if (!imageUrl) {
          res.status(400).json({
            error: 'Adicione pelo menos uma foto da peça antes de gerar o título.',
          });
          return;
        }

        const loaded = await loadImageForAiTitle(imageUrl);
        if (!loaded.ok) {
          res.status(400).json({ error: loaded.error });
          return;
        }

        const rawBrand = typeof body.brand === 'string' ? body.brand.trim().slice(0, 80) : '';
        const cleanBrand =
          rawBrand && rawBrand.toLowerCase() !== 'seleção artchê' ? rawBrand : '';
        const cleanCategories = Array.isArray(body.categories)
          ? body.categories
              .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
              .map((c) => c.trim().replace(/^\/+|\/+$/g, '').slice(0, 40))
              .slice(0, 6)
          : [];

        const contextLines = [
          'Analise a imagem do produto de moda de inverno/viagem da loja Artchê e crie títulos comerciais em português do Brasil.',
          cleanBrand ? `Marca informada: ${cleanBrand}.` : 'Marca: só cite marca se estiver claramente legível na peça.',
          cleanCategories.length > 0
            ? `Categorias selecionadas: ${cleanCategories.join(', ')}.`
            : 'Identifique o tipo e gênero (Feminino, Masculino, Infantil ou Unissex) apenas se estiver claro na imagem.',
          'Retorne 1 título principal (melhor opção) e 3 sugestões alternativas curtas e elegantes no estilo editorial de catálogo (máximo 75 caracteres cada, sem aspas, sem emojis, sem preço e sem palavras genéricas como "lindo" ou "promoção").',
        ];

        const response = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: loaded.mimeType,
                  data: loaded.dataBase64,
                },
              },
              {
                text: contextLines.join('\n'),
              },
            ],
          },
          config: {
            systemInstruction:
              'Você é redator(a) de catálogo de moda de inverno da loja Artchê (Brasília). Crie títulos objetivos, precisos e sofisticados em português do Brasil descrevendo tipo da peça, público (quando claro), material/detalhe marcante e cor principal (ex.: "Jaqueta Puffer Feminina Off-White com Capuz", "Bota Impermeável Masculina Couro Marrom", "Suéter Tricô Gola Alta Azul-Marinho"). Nunca invente detalhes que não aparecem na foto.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                title: {
                  type: Type.STRING,
                  description: 'Melhor título comercial principal da peça em português (até 75 caracteres).',
                },
                suggestions: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: 'Lista de 3 títulos alternativos variados em português (até 75 caracteres cada).',
                },
              },
              required: ['title', 'suggestions'],
            },
            thinkingConfig: {
              thinkingLevel: ThinkingLevel.LOW,
            },
          },
        });

        const rawJson = (response.text ?? '').trim();
        let parsed: { title?: unknown; suggestions?: unknown } = {};
        try {
          parsed = JSON.parse(rawJson) as { title?: unknown; suggestions?: unknown };
        } catch {
          res.status(502).json({
            error: 'Não foi possível interpretar o título gerado. Tente novamente.',
          });
          return;
        }

        const sanitizeTitle = (val: unknown): string =>
          typeof val === 'string'
            ? val.replace(/^["'“”]+|["'“”]+$/g, '').replace(/\s+/g, ' ').trim().slice(0, 140)
            : '';

        const primaryTitle = sanitizeTitle(parsed.title);
        const suggestions = Array.isArray(parsed.suggestions)
          ? Array.from(
              new Set(
                parsed.suggestions
                  .map(sanitizeTitle)
                  .filter((t) => t.length >= 2 && t.toLowerCase() !== primaryTitle.toLowerCase())
              )
            ).slice(0, 3)
          : [];

        if (!primaryTitle || primaryTitle.length < 2) {
          res.status(502).json({
            error: 'A IA não retornou um título válido para esta imagem. Tente novamente.',
          });
          return;
        }

        res.status(200).json({
          title: primaryTitle,
          suggestions,
        });
      } catch (err) {
        console.error('AI title generation error:', err);
        const msg = err instanceof Error ? err.message : String(err || '');
        if (/API_KEY_INVALID|PERMISSION_DENIED|403|401/i.test(msg)) {
          res.status(403).json({
            error:
              'Chave da API Gemini inválida ou sem permissão. Verifique em Settings > Secrets.',
          });
          return;
        }
        if (/RESOURCE_EXHAUSTED|429|quota/i.test(msg)) {
          res.status(429).json({
            error:
              'Limite de uso da API Gemini atingido temporariamente. Aguarde alguns instantes ou verifique sua chave em Settings > Secrets.',
          });
          return;
        }
        res.status(500).json({
          error: 'Não foi possível gerar o título pela imagem agora. Tente novamente.',
        });
      }
    }
  );

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api/') && err && typeof err === 'object' && 'type' in err) {
      const payloadErr = err as { type?: string };
      if (payloadErr.type === 'entity.too.large') {
        res.status(413).json({
          error: 'O arquivo excede o tamanho máximo permitido (40 MB) para armazenamento permanente.',
        });
        return;
      }
    }
    next(err);
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    const indexHtmlPath = path.join(distDir, 'index.html');
    app.use(express.static(distDir));
    app.get(/^\/produto\/([^/]+)\/?$/, async (req: Request, res: Response) => {
      try {
        const html = await fs.promises.readFile(indexHtmlPath, 'utf8');
        const productId = decodeURIComponent(req.params[0] || '');
        const meta = await resolveProductShareMeta(productId);
        if (meta) {
          res
            .status(200)
            .type('html')
            .send(injectProductMetaHtml(html, meta, getRequestOrigin(req), req.originalUrl));
          return;
        }
        res.status(200).type('html').send(html);
      } catch {
        res.sendFile(indexHtmlPath);
      }
    });
    app.get('*', (req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) {
        next();
        return;
      }
      res.sendFile(indexHtmlPath);
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.get(/^\/produto\/([^/]+)\/?$/, async (req: Request, res: Response, next: NextFunction) => {
      const accept = req.headers.accept || '';
      if (!accept.includes('text/html') && !accept.includes('*/*')) {
        next();
        return;
      }
      try {
        const rawHtml = await fs.promises.readFile(
          path.resolve(process.cwd(), 'index.html'),
          'utf8'
        );
        const transformed = await vite.transformIndexHtml(req.originalUrl, rawHtml);
        const productId = decodeURIComponent(req.params[0] || '');
        const meta = await resolveProductShareMeta(productId);
        const output = meta
          ? injectProductMetaHtml(transformed, meta, getRequestOrigin(req), req.originalUrl)
          : transformed;
        res.status(200).type('html').send(output);
      } catch (err) {
        vite.ssrFixStacktrace(err as Error);
        next(err);
      }
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Artchê server listening on port ${PORT}`);
  });
}

void startServer();
