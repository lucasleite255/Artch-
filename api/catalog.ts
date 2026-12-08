import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  fetchPublicCatalogFromFirestore,
  type PublicCatalogPayload,
} from './_lib/firebaseRest.js';

const EDGE_CACHE_HEADER = 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400';
const INSTANCE_FRESH_MS = 60 * 1000;

let lastGoodCatalog: PublicCatalogPayload | null = null;
let lastFetchedAt = 0;

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    res.status(405).json({ error: 'Método não permitido.' });
    return;
  }

  // Warm-instance short cache so bursts hitting the same lambda never stampede Firestore
  if (lastGoodCatalog && Date.now() - lastFetchedAt < INSTANCE_FRESH_MS) {
    res.setHeader('Cache-Control', EDGE_CACHE_HEADER);
    res.setHeader('CDN-Cache-Control', EDGE_CACHE_HEADER);
    res.setHeader('Vercel-CDN-Cache-Control', EDGE_CACHE_HEADER);
    res.status(200).json(lastGoodCatalog);
    return;
  }

  const result = await fetchPublicCatalogFromFirestore();
  if (result.ok) {
    lastGoodCatalog = result.payload;
    lastFetchedAt = Date.now();
    res.setHeader('Cache-Control', EDGE_CACHE_HEADER);
    res.setHeader('CDN-Cache-Control', EDGE_CACHE_HEADER);
    res.setHeader('Vercel-CDN-Cache-Control', EDGE_CACHE_HEADER);
    res.status(200).json(result.payload);
    return;
  }

  // If Firestore transiently errors/throttles, serve last known good catalog instead of taking the store offline
  if (lastGoodCatalog) {
    res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=120, stale-while-revalidate=86400');
    res.setHeader('X-Catalog-Stale', '1');
    res.status(200).json(lastGoodCatalog);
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
}
