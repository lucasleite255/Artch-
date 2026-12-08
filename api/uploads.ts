import type { VercelRequest, VercelResponse } from '@vercel/node';
import { list, put } from '@vercel/blob';
import {
  fetchLegacyMediaFromFirestore,
  filenameToMediaId,
  getVercelBlobAuthOptions,
  getVercelBlobConfig,
} from './_lib/firebaseRest.js';

const BLOB_PREFIX = 'artche-media/';
const IMMUTABLE_CDN_CACHE = 'public, max-age=31536000, s-maxage=31536000, immutable';

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    res.status(405).end();
    return;
  }

  const rawParam = req.query.filename;
  const filename = (Array.isArray(rawParam) ? rawParam[0] : rawParam || '').trim();
  if (!filenameToMediaId(filename)) {
    res.status(404).end();
    return;
  }

  const blobCfg = getVercelBlobConfig();
  const blobAuth = getVercelBlobAuthOptions(blobCfg);
  const blobPath = `${BLOB_PREFIX}${filename}`;

  // 1. If Vercel Blob is enabled, serve directly from Vercel Blob CDN (zero Firestore reads!)
  if (blobCfg.enabled) {
    try {
      const existing = await list({ prefix: blobPath, limit: 5, ...blobAuth });
      const exactMatch = existing.blobs.find((b) => b.pathname === blobPath);
      if (exactMatch?.url) {
        res.setHeader('Cache-Control', IMMUTABLE_CDN_CACHE);
        res.setHeader('CDN-Cache-Control', IMMUTABLE_CDN_CACHE);
        res.setHeader('Vercel-CDN-Cache-Control', IMMUTABLE_CDN_CACHE);
        res.redirect(307, exactMatch.url);
        return;
      }
    } catch (err) {
      console.error('Vercel Blob lookup failed for', filename, err);
    }
  }

  // 2. Fallback once to legacy Firestore mediaAssets; auto-migrate to Vercel Blob + cache 1 year on Vercel Edge CDN!
  const legacy = await fetchLegacyMediaFromFirestore(filename, {
    maxDirectBytes: blobCfg.enabled ? 40 * 1024 * 1024 : 4 * 1024 * 1024,
  });

  if (legacy.status === 'not_found') {
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=600');
    res.status(404).end();
    return;
  }

  if (legacy.status === 'too_large') {
    res.setHeader('Cache-Control', 'no-store');
    res.status(413).end();
    return;
  }

  if (legacy.status !== 'ok') {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', '5');
    res.status(503).end();
    return;
  }

  if (blobCfg.enabled) {
    try {
      const uploaded = await put(blobPath, legacy.buffer, {
        access: 'public',
        addRandomSuffix: false,
        contentType: legacy.mimeType,
        cacheControlMaxAge: 31536000,
        ...blobAuth,
      });
      if (uploaded.url) {
        res.setHeader('Cache-Control', IMMUTABLE_CDN_CACHE);
        res.setHeader('CDN-Cache-Control', IMMUTABLE_CDN_CACHE);
        res.setHeader('Vercel-CDN-Cache-Control', IMMUTABLE_CDN_CACHE);
        res.redirect(307, uploaded.url);
        return;
      }
    } catch (err) {
      console.error('Auto-migration to Vercel Blob failed for', filename, err);
    }
  }

  // If file is within Vercel serverless response limit (~4 MB), serve directly with 1-year Edge CDN cache
  if (legacy.buffer.length > 4 * 1024 * 1024) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(413).end();
    return;
  }

  res.setHeader('Content-Type', legacy.mimeType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', IMMUTABLE_CDN_CACHE);
  res.setHeader('CDN-Cache-Control', IMMUTABLE_CDN_CACHE);
  res.setHeader('Vercel-CDN-Cache-Control', IMMUTABLE_CDN_CACHE);
  res.setHeader('Content-Length', String(legacy.buffer.length));
  if (req.method === 'HEAD') {
    res.status(200).end();
    return;
  }
  res.status(200).send(legacy.buffer);
}
