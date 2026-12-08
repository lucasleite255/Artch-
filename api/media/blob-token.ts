import type { VercelRequest, VercelResponse } from '@vercel/node';
import { issueSignedToken } from '@vercel/blob';
import {
  handleUpload,
  handleUploadPresigned,
  type HandleUploadBody,
  type HandleUploadPresignedBody,
} from '@vercel/blob/client';
import {
  ALLOWED_MEDIA_CONTENT_TYPES,
  getVercelBlobAuthOptions,
  getVercelBlobConfig,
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

  const blobCfg = getVercelBlobConfig();
  if (!blobCfg.enabled) {
    res.status(503).json({
      error:
        'Vercel Blob não está configurado ainda (conecte seu Blob Store no painel da Vercel).',
    });
    return;
  }

  const rawBody = req.body as { type?: string } | undefined;
  const isPresignedFlow =
    rawBody?.type === 'blob.generate-presigned-url' ||
    (blobCfg.mode === 'oidc' && rawBody?.type === 'blob.upload-completed');

  try {
    if (isPresignedFlow || blobCfg.mode === 'oidc') {
      const body = req.body as HandleUploadPresignedBody;
      const blobAuth = getVercelBlobAuthOptions(blobCfg);

      const jsonResponse = await handleUploadPresigned({
        body,
        request: req,
        webhookPublicKey: blobCfg.webhookPublicKey,
        getSignedToken: async (pathname) => {
          const authCheck = await verifyAdminToken(req.headers.authorization);
          if (!authCheck.ok || !authCheck.uid) {
            throw new Error(authCheck.reason || 'Permissão administrativa necessária.');
          }

          if (!SAFE_BLOB_PATH_PATTERN.test(pathname)) {
            throw new Error('Nome de arquivo inválido para envio à CDN.');
          }

          const token = await issueSignedToken({
            ...blobAuth,
            pathname,
            operations: ['put'],
            allowedContentTypes: ALLOWED_MEDIA_CONTENT_TYPES,
            maximumSizeInBytes: MAX_UPLOAD_BYTES,
            validUntil: Date.now() + 10 * 60 * 1000,
          });

          return {
            token,
            urlOptions: {
              allowedContentTypes: ALLOWED_MEDIA_CONTENT_TYPES,
              maximumSizeInBytes: MAX_UPLOAD_BYTES,
              addRandomSuffix: false,
              cacheControlMaxAge: 31536000,
            },
          };
        },
      });

      res.status(200).json(jsonResponse);
      return;
    }

    const body = req.body as HandleUploadBody;
    const jsonResponse = await handleUpload({
      token: blobCfg.token,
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
          cacheControlMaxAge: 31536000,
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
