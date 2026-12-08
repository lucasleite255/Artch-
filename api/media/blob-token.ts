import type { VercelRequest, VercelResponse } from '@vercel/node';
import { handleUpload, type HandleUploadBody } from '@vercel/blob/client';
import {
  ALLOWED_MEDIA_CONTENT_TYPES,
  getVercelBlobToken,
  verifyAdminToken,
} from '../_lib/firebaseRest.js';

const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;
const SAFE_BLOB_PATH_PATTERN = /^artche-media\/[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp|avif|mp4|webm|mov|m4v)$/i;

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Método não permitido.' });
    return;
  }

  const token = getVercelBlobToken();
  if (!token) {
    res.status(503).json({
      error:
        'Vercel Blob não está configurado ainda (adicione Storage > Blob no painel da Vercel).',
    });
    return;
  }

  const body = req.body as HandleUploadBody;

  try {
    const jsonResponse = await handleUpload({
      token,
      body,
      request: req,
      onBeforeGenerateToken: async (pathname) => {
        const authCheck = await verifyAdminToken(req.headers.authorization);
        if (!authCheck.ok || !authCheck.uid) {
          throw new Error(authCheck.reason || 'Permissão administrativa necessária.');
        }

        if (!SAFE_BLOB_PATH_PATTERN.test(pathname)) {
          throw new Error('Nome de arquivo inválido para envio à CDN.');
        }

        return {
          allowedContentTypes: ALLOWED_MEDIA_CONTENT_TYPES,
          maximumSizeInBytes: MAX_UPLOAD_BYTES,
          addRandomSuffix: false,
          tokenPayload: JSON.stringify({
            uid: authCheck.uid,
          }),
        };
      },
      onUploadCompleted: async () => {
        // Upload completed directly to Vercel Blob CDN (zero Firestore writes)
      },
    });

    res.status(200).json(jsonResponse);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Não foi possível autorizar o envio.';
    const isAuthErr = /autenticação|autorizado|permissão|token|sessão|verificado/i.test(message);
    res.status(isAuthErr ? 401 : 400).json({ error: message });
  }
}
