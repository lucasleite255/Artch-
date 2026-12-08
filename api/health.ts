import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getVercelBlobConfig } from './_lib/firebaseRest.js';

export default function handler(_req: VercelRequest, res: VercelResponse): void {
  const blobCfg = getVercelBlobConfig();
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    ok: true,
    uploads: true,
    blobEnabled: blobCfg.enabled,
    blobMode: blobCfg.mode,
    catalogCdn: true,
  });
}
