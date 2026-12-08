import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getVercelBlobToken } from './_lib/firebaseRest.js';

export default function handler(_req: VercelRequest, res: VercelResponse): void {
  const blobEnabled = Boolean(getVercelBlobToken());
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    ok: true,
    uploads: true,
    blobEnabled,
    catalogCdn: true,
  });
}
