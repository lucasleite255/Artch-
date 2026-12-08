import { fetchFirestoreMediaBinary } from './_firestore.ts';

interface ServerlessReq {
  method?: string;
  query?: Record<string, string | string[] | undefined>;
}

interface ServerlessRes {
  status: (code: number) => ServerlessRes;
  setHeader: (name: string, value: string) => void;
  send: (body: unknown) => void;
  end: (body?: unknown) => void;
}

export default async function handler(req: ServerlessReq, res: ServerlessRes): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    res.status(405).end();
    return;
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');

  const rawFile = req.query?.file;
  const filename = Array.isArray(rawFile) ? rawFile[0] || '' : rawFile || '';

  const result = await fetchFirestoreMediaBinary(filename);

  if (result.status === 'not_found') {
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300');
    res.status(404).end();
    return;
  }

  if (result.status === 'too_large') {
    res.setHeader('Cache-Control', 'no-store');
    res.status(413).end();
    return;
  }

  if (result.status === 'transient_error') {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', '5');
    res.status(503).end();
    return;
  }

  // Immutable 1-year Edge CDN + browser cache since upload filenames contain unique timestamps + UUIDs
  res.setHeader('Content-Type', result.mimeType);
  res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
  res.setHeader('CDN-Cache-Control', 'public, s-maxage=31536000, immutable');
  res.setHeader('Vercel-CDN-Cache-Control', 'public, s-maxage=31536000, immutable');

  if (req.method === 'HEAD') {
    res.status(200).end();
    return;
  }

  res.status(200).send(result.buffer);
}
