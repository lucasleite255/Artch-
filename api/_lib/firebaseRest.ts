import fs from 'node:fs';
import path from 'node:path';

export interface FirebaseAppletConfig {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId: string;
}

const BOOTSTRAPPED_ADMIN_EMAILS = new Set([
  'lucasleite255@gmail.com',
  'artchesul@gmail.com',
]);

export const ALLOWED_IMAGE_MIMES: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/avif': '.avif',
};

export const ALLOWED_VIDEO_MIMES: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-m4v': '.m4v',
};

export const ALLOWED_MEDIA_CONTENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-m4v',
];

export interface VercelBlobConfig {
  enabled: boolean;
  mode: 'token' | 'oidc' | 'none';
  token?: string;
  storeId?: string;
  webhookPublicKey?: string;
}

export function getVercelBlobToken(): string | undefined {
  const direct = process.env.BLOB_READ_WRITE_TOKEN?.trim();
  if (direct) return direct;
  for (const [key, val] of Object.entries(process.env)) {
    if (
      key.endsWith('_READ_WRITE_TOKEN') &&
      typeof val === 'string' &&
      val.trim().startsWith('vercel_blob_rw_')
    ) {
      return val.trim();
    }
  }
  return undefined;
}

export function getVercelBlobStoreId(): string | undefined {
  const direct = process.env.BLOB_STORE_ID?.trim();
  if (direct) return direct;
  for (const [key, val] of Object.entries(process.env)) {
    if (
      key.endsWith('_BLOB_STORE_ID') &&
      typeof val === 'string' &&
      val.trim().startsWith('store_')
    ) {
      return val.trim();
    }
  }
  return undefined;
}

export function getVercelBlobConfig(): VercelBlobConfig {
  const webhookPublicKey = process.env.BLOB_WEBHOOK_PUBLIC_KEY?.trim() || undefined;
  const storeId = getVercelBlobStoreId();
  const token = getVercelBlobToken();

  // Prefer OIDC mode when Vercel connected the store with BLOB_STORE_ID (modern Vercel Blob auth)
  if (storeId && !token) {
    return {
      enabled: true,
      mode: 'oidc',
      storeId,
      webhookPublicKey,
    };
  }
  if (token) {
    return {
      enabled: true,
      mode: 'token',
      token,
      storeId,
      webhookPublicKey,
    };
  }
  return { enabled: false, mode: 'none' };
}

export function getVercelBlobAuthOptions(
  cfg: VercelBlobConfig
): { token: string } | { storeId: string } | Record<string, never> {
  if (cfg.mode === 'token' && cfg.token) {
    return { token: cfg.token };
  }
  if (cfg.mode === 'oidc' && cfg.storeId) {
    return { storeId: cfg.storeId };
  }
  return {};
}

let cachedConfig: FirebaseAppletConfig | null = null;

export function getFirebaseConfig(): FirebaseAppletConfig {
  if (cachedConfig) return cachedConfig;
  const candidatePaths = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
    path.resolve(process.cwd(), '..', 'firebase-applet-config.json'),
  ];
  for (const p of candidatePaths) {
    if (fs.existsSync(p)) {
      cachedConfig = JSON.parse(fs.readFileSync(p, 'utf8')) as FirebaseAppletConfig;
      return cachedConfig;
    }
  }
  throw new Error('firebase-applet-config.json not found');
}

export function getFirestoreDocumentsBaseUrl(): string {
  const cfg = getFirebaseConfig();
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    cfg.projectId
  )}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents`;
}

export function filenameToMediaId(filename: string): string | null {
  const clean = filename.trim();
  if (!/^[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp|avif|mp4|webm|mov|m4v)$/i.test(clean)) {
    return null;
  }
  const mediaId = clean.toLowerCase().replace(/\./g, '-');
  if (!/^[a-zA-Z0-9_-]{2,64}$/.test(mediaId)) {
    return null;
  }
  return mediaId;
}

export function normalizePlayableMime(mimeType: string, filename: string): string {
  const lower = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (lower === 'video/quicktime' || lower === 'video/x-m4v') return 'video/mp4';
  if (lower === 'image/jpg') return 'image/jpeg';
  if (ALLOWED_MEDIA_CONTENT_TYPES.includes(lower)) return lower;
  const lowerName = filename.toLowerCase();
  if (lowerName.endsWith('.webm')) return 'video/webm';
  if (lowerName.endsWith('.mp4') || lowerName.endsWith('.mov') || lowerName.endsWith('.m4v')) {
    return 'video/mp4';
  }
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  if (lowerName.endsWith('.avif')) return 'image/avif';
  return 'image/jpeg';
}

export async function verifyAdminToken(authHeader: string | undefined): Promise<{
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

  const cfg = getFirebaseConfig();
  const lookupRes = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(cfg.apiKey)}`,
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

  const adminDocUrl = `${getFirestoreDocumentsBaseUrl()}/admins/${encodeURIComponent(user.localId)}`;
  const adminRes = await fetch(adminDocUrl, {
    headers: { Authorization: `Bearer ${idToken}` },
  });

  if (!adminRes.ok) {
    return { ok: false, reason: 'Permissão administrativa necessária.' };
  }

  const adminDoc = (await adminRes.json()) as {
    fields?: { role?: { stringValue?: string } };
  };

  if (adminDoc.fields?.role?.stringValue !== 'admin') {
    return { ok: false, reason: 'Permissão administrativa necessária.' };
  }

  return { ok: true, uid: user.localId, idToken };
}

type FirestoreFieldValue = {
  stringValue?: string;
  integerValue?: string;
  doubleValue?: number;
  booleanValue?: boolean;
  timestampValue?: string;
  arrayValue?: { values?: FirestoreFieldValue[] };
};

type FirestoreRestDocument = {
  name?: string;
  fields?: Record<string, FirestoreFieldValue>;
};

function docIdFromName(name?: string): string {
  if (!name) return '';
  const parts = name.split('/');
  return parts[parts.length - 1] || '';
}

function parseTimestampSeconds(field?: FirestoreFieldValue): { seconds: number } | undefined {
  const iso = field?.timestampValue;
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  return { seconds: Math.floor(ms / 1000) };
}

function parseStringArray(field?: FirestoreFieldValue): string[] {
  const values = field?.arrayValue?.values;
  if (!Array.isArray(values)) return [];
  return values
    .map((v) => (typeof v.stringValue === 'string' ? v.stringValue : ''))
    .filter(Boolean);
}

function parseNumber(field?: FirestoreFieldValue): number | undefined {
  if (typeof field?.integerValue === 'string') {
    const n = Number(field.integerValue);
    return Number.isFinite(n) ? n : undefined;
  }
  if (typeof field?.doubleValue === 'number' && Number.isFinite(field.doubleValue)) {
    return field.doubleValue;
  }
  return undefined;
}

async function runPublicCollectionQuery(
  collectionId: string,
  filter: Record<string, unknown>
): Promise<{ ok: true; docs: FirestoreRestDocument[] } | { ok: false; status: number; message: string }> {
  const queryUrl = `${getFirestoreDocumentsBaseUrl()}:runQuery`;
  const res = await fetch(queryUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId }],
        where: filter,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { ok: false, status: res.status, message: errText };
  }

  const rows = (await res.json()) as Array<{ document?: FirestoreRestDocument }>;
  const docs = rows
    .map((row) => row.document)
    .filter((doc): doc is FirestoreRestDocument => Boolean(doc && doc.fields));
  return { ok: true, docs };
}

export interface PublicCatalogPayload {
  products: Array<Record<string, unknown>>;
  removedRecords: Array<Record<string, unknown>>;
  categories: Array<Record<string, unknown>>;
  heroSlides: Array<Record<string, unknown>>;
  generatedAt: number;
}

export async function fetchPublicCatalogFromFirestore(): Promise<
  | { ok: true; payload: PublicCatalogPayload }
  | { ok: false; status: number; message: string }
> {
  const [productsRes, removedRes, categoriesRes, slidesRes] = await Promise.all([
    runPublicCollectionQuery('products', {
      fieldFilter: {
        field: { fieldPath: 'status' },
        op: 'EQUAL',
        value: { stringValue: 'active' },
      },
    }),
    runPublicCollectionQuery('removedProducts', {
      fieldFilter: {
        field: { fieldPath: 'status' },
        op: 'IN',
        value: {
          arrayValue: {
            values: [{ stringValue: 'removed' }, { stringValue: 'purged' }],
          },
        },
      },
    }),
    runPublicCollectionQuery('categories', {
      fieldFilter: {
        field: { fieldPath: 'status' },
        op: 'EQUAL',
        value: { stringValue: 'active' },
      },
    }),
    runPublicCollectionQuery('heroSlides', {
      fieldFilter: {
        field: { fieldPath: 'status' },
        op: 'EQUAL',
        value: { stringValue: 'active' },
      },
    }),
  ]);

  if (!productsRes.ok) return productsRes;
  if (!removedRes.ok) return removedRes;
  if (!categoriesRes.ok) return categoriesRes;
  if (!slidesRes.ok) return slidesRes;

  const products = productsRes.docs.map((doc) => {
    const f = doc.fields || {};
    const id = f.id?.stringValue || docIdFromName(doc.name);
    const videoUrl = (f.videoUrl?.stringValue || '').trim() || undefined;
    const coverType = f.coverType?.stringValue === 'video' && videoUrl ? 'video' : 'image';
    const featuredOnHome =
      typeof f.featuredOnHome?.booleanValue === 'boolean'
        ? f.featuredOnHome.booleanValue
        : undefined;
    const featuredOrder = parseNumber(f.featuredOrder);
    return {
      id,
      name: f.name?.stringValue || '',
      brand: f.brand?.stringValue || '',
      categories: parseStringArray(f.categories),
      images: parseStringArray(f.images),
      cover: f.cover?.stringValue || undefined,
      videoUrl,
      coverType,
      featuredOnHome,
      featuredOrder,
      variants: parseStringArray(f.variants),
      catalogSource: f.catalogSource?.stringValue || 'admin-dashboard',
      status: 'active',
      createdAt: parseTimestampSeconds(f.createdAt),
      updatedAt: parseTimestampSeconds(f.updatedAt),
    };
  });

  products.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));

  const removedRecords = removedRes.docs.map((doc) => {
    const f = doc.fields || {};
    const id = f.id?.stringValue || docIdFromName(doc.name);
    return {
      id,
      name: f.name?.stringValue || id,
      status: f.status?.stringValue === 'purged' ? 'purged' : 'removed',
      removedAt: parseTimestampSeconds(f.removedAt),
      removedBy: f.removedBy?.stringValue || '',
    };
  });

  const categories = categoriesRes.docs.map((doc) => {
    const f = doc.fields || {};
    const slug = f.slug?.stringValue || docIdFromName(doc.name);
    return {
      slug,
      name: f.name?.stringValue || slug,
      description: f.description?.stringValue || '',
      tag: f.tag?.stringValue || `/${slug}/`,
      coverImage: f.coverImage?.stringValue || '',
      showOnHome: f.showOnHome?.booleanValue !== false,
      sortOrder: parseNumber(f.sortOrder) ?? 50,
      isBuiltIn: f.isBuiltIn?.booleanValue === true,
      createdAt: parseTimestampSeconds(f.createdAt),
      updatedAt: parseTimestampSeconds(f.updatedAt),
    };
  });

  const heroSlides = slidesRes.docs.map((doc) => {
    const f = doc.fields || {};
    const id = f.id?.stringValue || docIdFromName(doc.name);
    const videoUrl = (f.videoUrl?.stringValue || '').trim();
    const imageUrl = (f.imageUrl?.stringValue || '').trim();
    const mobileImageUrl = (f.mobileImageUrl?.stringValue || '').trim();
    const fp = f.focalPoint?.stringValue;
    const focalPoint =
      fp === 'top' || fp === 'center' || fp === 'bottom' || fp === 'left' || fp === 'right'
        ? fp
        : undefined;
    const fit = f.imageFit?.stringValue;
    const imageFit = fit === 'cover' || fit === 'contain' ? fit : undefined;
    const mediaType = f.mediaType?.stringValue === 'video' && videoUrl ? 'video' : 'image';
    return {
      id,
      title: f.title?.stringValue || '',
      description: f.description?.stringValue || '',
      ctaLabel: f.ctaLabel?.stringValue || 'Ver mais',
      ctaPath: f.ctaPath?.stringValue || '/catalogo/',
      mediaType,
      imageUrl,
      mobileImageUrl: mobileImageUrl || undefined,
      focalPoint,
      imageFit,
      videoUrl,
      visible: f.visible?.booleanValue !== false,
      sortOrder: parseNumber(f.sortOrder) ?? 50,
      isBuiltIn: f.isBuiltIn?.booleanValue === true,
      status: 'active',
      createdAt: parseTimestampSeconds(f.createdAt),
      updatedAt: parseTimestampSeconds(f.updatedAt),
    };
  });

  return {
    ok: true,
    payload: {
      products,
      removedRecords,
      categories,
      heroSlides,
      generatedAt: Date.now(),
    },
  };
}

export type LegacyMediaFetchResult =
  | { status: 'ok'; buffer: Buffer; mimeType: string }
  | { status: 'too_large'; mimeType: string; size: number }
  | { status: 'not_found' }
  | { status: 'transient_error' };

async function fetchJsonWithBackoff(
  url: string
): Promise<{ status: number; json?: unknown }> {
  const delays = [350, 900];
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
        return { status: 429 };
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

export async function fetchLegacyMediaFromFirestore(
  filename: string,
  options?: { maxDirectBytes?: number }
): Promise<LegacyMediaFetchResult> {
  const mediaId = filenameToMediaId(filename);
  if (!mediaId) return { status: 'not_found' };

  const baseUrl = `${getFirestoreDocumentsBaseUrl()}/mediaAssets/${encodeURIComponent(mediaId)}`;
  const docRes = await fetchJsonWithBackoff(baseUrl);
  if (docRes.status === 404 || docRes.status === 403) {
    return { status: 'not_found' };
  }
  if (docRes.status !== 200 || !docRes.json) {
    return { status: 'transient_error' };
  }

  const data = docRes.json as {
    fields?: {
      status?: { stringValue?: string };
      mimeType?: { stringValue?: string };
      dataBase64?: { stringValue?: string };
      chunkCount?: { integerValue?: string };
      size?: { integerValue?: string };
    };
  };
  const f = data.fields;
  if (!f || f.status?.stringValue !== 'active') {
    return { status: 'not_found' };
  }

  const rawMime = (f.mimeType?.stringValue || '').toLowerCase();
  const playableMime = normalizePlayableMime(rawMime, filename);
  const declaredSize = Number(f.size?.integerValue || '0');
  const maxDirectBytes = options?.maxDirectBytes ?? 4 * 1024 * 1024;
  const chunkCount = Number(f.chunkCount?.integerValue || '0');

  if (maxDirectBytes > 0 && declaredSize > maxDirectBytes) {
    return { status: 'too_large', mimeType: playableMime, size: declaredSize };
  }

  if (chunkCount > 0 && chunkCount <= 85) {
    const buffers: Buffer[] = new Array(chunkCount);
    const BATCH = 4;
    for (let start = 0; start < chunkCount; start += BATCH) {
      const indices: number[] = [];
      for (let i = start; i < Math.min(start + BATCH, chunkCount); i++) {
        indices.push(i);
      }
      const fetched = await Promise.all(
        indices.map(async (idx) => {
          const chunkRes = await fetchJsonWithBackoff(`${baseUrl}/chunks/c${idx}`);
          if (chunkRes.status === 404 || chunkRes.status === 403) {
            return { status: 'not_found' as const };
          }
          if (chunkRes.status !== 200 || !chunkRes.json) {
            return { status: 'transient_error' as const };
          }
          const cf = (chunkRes.json as {
            fields?: { status?: { stringValue?: string }; dataBase64?: { stringValue?: string } };
          }).fields;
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
    const finalBuf = Buffer.concat(buffers);
    if (finalBuf.length === 0) return { status: 'not_found' };
    return { status: 'ok', buffer: finalBuf, mimeType: playableMime };
  }

  if (f.dataBase64?.stringValue) {
    const buf = Buffer.from(f.dataBase64.stringValue, 'base64');
    if (buf.length === 0) return { status: 'not_found' };
    return { status: 'ok', buffer: buf, mimeType: playableMime };
  }

  return { status: 'not_found' };
}
