import type { VercelRequest, VercelResponse } from '@vercel/node';

export default function handler(_req: VercelRequest, res: VercelResponse): void {
  const blobEnabled = Boolean(process.env.BLOB_READ_WRITE_TOKEN?.trim());
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    ok: true,
    uploads: true,
    blobEnabled,
    catalogCdn: true,
  });
}
