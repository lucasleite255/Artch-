import type { VercelRequest, VercelResponse } from '@vercel/node';
import { list } from '@vercel/blob';
import {
  getFirestoreDocumentsBaseUrl,
  getVercelBlobAuthOptions,
  getVercelBlobConfig,
  verifyAdminToken,
} from '../_lib/firebaseRest.js';

interface MediaLibraryItem {
  url: string;
  filename: string;
  folder: string;
  mediaType: 'image' | 'video';
  mtimeMs: number;
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({ error: 'Método não permitido.' });
    return;
  }

  try {
    const authCheck = await verifyAdminToken(req.headers.authorization);
    if (!authCheck.ok) {
      res.status(401).json({ error: authCheck.reason || 'Não autorizado.' });
      return;
    }

    const items: MediaLibraryItem[] = [];
    const seenFilenames = new Set<string>();

    // 1. List CDN media from Vercel Blob first (zero Firestore reads!)
    const blobCfg = getVercelBlobConfig();
    if (blobCfg.enabled) {
      const blobAuth = getVercelBlobAuthOptions(blobCfg);
      try {
        let cursor: string | undefined;
        for (let page = 0; page < 5; page++) {
          const result = await list({ prefix: 'artche-media/', limit: 250, cursor, ...blobAuth });
          for (const blob of result.blobs) {
            const filename = blob.pathname.replace(/^artche-media\//, '');
            if (!filename || filename.includes('/') || seenFilenames.has(filename)) continue;
            seenFilenames.add(filename);
            const isVid = /\.(mp4|webm|mov|m4v)$/i.test(filename);
            items.push({
              url: blob.url,
              filename,
              folder: 'cdn',
              mediaType: isVid ? 'video' : 'image',
              mtimeMs: blob.uploadedAt ? new Date(blob.uploadedAt).getTime() : 0,
            });
          }
          if (!result.hasMore || !result.cursor) break;
          cursor = result.cursor;
        }
      } catch (err) {
        console.error('Vercel Blob library list error:', err);
      }
    }

    // 2. Also include any legacy Firestore mediaAssets not yet in Blob
    if (authCheck.idToken) {
      try {
        const queryUrl = `${getFirestoreDocumentsBaseUrl()}:runQuery`;
        const fsRes = await fetch(queryUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authCheck.idToken}`,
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
        if (fsRes.ok) {
          const rows = (await fsRes.json()) as Array<{
            document?: {
              fields?: {
                filename?: { stringValue?: string };
                mediaType?: { stringValue?: string };
                mimeType?: { stringValue?: string };
                createdAt?: { timestampValue?: string };
              };
            };
          }>;
          for (const row of rows) {
            const fn = row.document?.fields?.filename?.stringValue;
            if (!fn || seenFilenames.has(fn)) continue;
            seenFilenames.add(fn);
            const declaredType = row.document?.fields?.mediaType?.stringValue;
            const mimeType = row.document?.fields?.mimeType?.stringValue || '';
            const isVid =
              declaredType === 'video' ||
              mimeType.startsWith('video/') ||
              /\.(mp4|webm|mov|m4v)$/i.test(fn);
            const ts = row.document?.fields?.createdAt?.timestampValue;
            items.push({
              url: `/uploads/${fn}`,
              filename: fn,
              folder: 'uploads',
              mediaType: isVid ? 'video' : 'image',
              mtimeMs: ts ? Date.parse(ts) || 0 : 0,
            });
          }
        }
      } catch {
        // Non-fatal: still return Blob CDN items even if Firestore quota is busy
      }
    }

    items.sort((a, b) => b.mtimeMs - a.mtimeMs);

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      items: items.map(({ url, filename, folder, mediaType }) => ({
        url,
        filename,
        folder,
        mediaType,
      })),
    });
  } catch (err) {
    console.error('Media library API error:', err);
    res.status(500).json({ error: 'Erro ao listar mídias da biblioteca.' });
  }
}
