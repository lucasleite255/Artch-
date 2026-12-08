import {
  upload as uploadToVercelBlob,
  uploadPresigned as uploadPresignedToVercelBlob,
} from '@vercel/blob/client';
import {
  collection,
  doc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { auth, db } from './firebase';
import {
  filenameToMediaId,
  getBackendCapabilities,
  hasExpressMediaBackend,
  registerUploadedBlobUrl,
} from './mediaResolver';

export interface UploadedMediaResult {
  url: string;
  mediaType: 'image' | 'video';
  mimeType: string;
  size: number;
}

const SUPPORTED_DIRECT_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/avif',
]);

const ALLOWED_IMAGE_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/avif': '.avif',
};

const ALLOWED_VIDEO_EXT: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-m4v': '.m4v',
};

const MAX_DURABLE_IMAGE_BYTES = 450 * 1024;
const MAX_PERSISTED_IMAGE_BYTES = 680 * 1024;
const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
const VIDEO_CHUNK_BYTES = 512 * 1024;
const MAX_VIDEO_CHUNKS = 85;
const IMAGE_DIM_STEPS = [1400, 1100, 880];
const IMAGE_QUALITY_STEPS = [0.86, 0.78, 0.68, 0.56];

function inferVideoMimeFromName(filename: string): string | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.m4v')) return 'video/x-m4v';
  return null;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

function randomShortHex(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const arr = new Uint8Array(4);
    crypto.getRandomValues(arr);
    return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return Math.random().toString(16).slice(2, 10).padEnd(8, '0');
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality);
  });
}

async function prepareMediaForUpload(
  file: File | Blob,
  safeName: string
): Promise<{ payload: Blob; mimeType: string; filename: string }> {
  const rawType = (file.type || '').split(';')[0].trim().toLowerCase();
  const inferredVideoMime = inferVideoMimeFromName(safeName);

  if (rawType in ALLOWED_VIDEO_EXT || inferredVideoMime) {
    const resolvedVideoMime = rawType in ALLOWED_VIDEO_EXT ? rawType : inferredVideoMime!;
    return {
      payload: file,
      mimeType: resolvedVideoMime,
      filename: safeName,
    };
  }

  const isImageLike =
    rawType.startsWith('image/') ||
    /\.(jpe?g|png|webp|avif|jfif|bmp|gif|heic|heif)$/i.test(safeName);

  if (!isImageLike || typeof document === 'undefined') {
    return {
      payload: file,
      mimeType: rawType || 'application/octet-stream',
      filename: safeName,
    };
  }

  const normalizedMime = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
  if (SUPPORTED_DIRECT_IMAGE_MIMES.has(normalizedMime) && file.size <= MAX_DURABLE_IMAGE_BYTES) {
    return {
      payload: file,
      mimeType: normalizedMime,
      filename: safeName,
    };
  }

  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    let settled = false;

    const finishFallback = () => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(objectUrl);
      resolve({
        payload: file,
        mimeType: SUPPORTED_DIRECT_IMAGE_MIMES.has(normalizedMime) ? normalizedMime : 'image/jpeg',
        filename: safeName,
      });
    };

    img.onload = async () => {
      if (settled) return;
      try {
        const w = img.naturalWidth || 1200;
        const h = img.naturalHeight || 1500;
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finishFallback();
          return;
        }

        let bestBlob: Blob | null = null;
        for (const maxDim of IMAGE_DIM_STEPS) {
          const scale = Math.min(1, maxDim / Math.max(w, h));
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(h * scale));
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

          for (const quality of IMAGE_QUALITY_STEPS) {
            const candidate = await canvasToBlob(canvas, 'image/jpeg', quality);
            if (!candidate) continue;
            bestBlob = candidate;
            if (candidate.size <= MAX_DURABLE_IMAGE_BYTES) {
              settled = true;
              URL.revokeObjectURL(objectUrl);
              const nextName = safeName.replace(/\.[^.]+$/, '') + '.jpg';
              resolve({
                payload: candidate,
                mimeType: 'image/jpeg',
                filename: nextName,
              });
              return;
            }
          }
        }

        settled = true;
        URL.revokeObjectURL(objectUrl);
        if (bestBlob) {
          const nextName = safeName.replace(/\.[^.]+$/, '') + '.jpg';
          resolve({
            payload: bestBlob,
            mimeType: 'image/jpeg',
            filename: nextName,
          });
          return;
        }
        resolve({
          payload: file,
          mimeType: SUPPORTED_DIRECT_IMAGE_MIMES.has(normalizedMime) ? normalizedMime : 'image/jpeg',
          filename: safeName,
        });
      } catch {
        finishFallback();
      }
    };

    img.onerror = finishFallback;
    img.src = objectUrl;
  });
}

async function uploadMediaDirectToFirestore(
  payload: Blob,
  mimeType: string,
  uid: string
): Promise<UploadedMediaResult> {
  const normalizedMime = mimeType === 'image/jpg' ? 'image/jpeg' : mimeType;
  const isImage = normalizedMime in ALLOWED_IMAGE_EXT;
  const isVideo = normalizedMime in ALLOWED_VIDEO_EXT;

  if (!isImage && !isVideo) {
    throw new Error(
      'Formato não suportado. Use imagens (JPG, PNG, WebP, AVIF) ou vídeos (MP4, WebM, MOV, M4V).'
    );
  }

  if (payload.size <= 0) {
    throw new Error('Arquivo vazio ou inválido.');
  }

  if (isImage && payload.size > MAX_PERSISTED_IMAGE_BYTES) {
    throw new Error('A imagem excede o limite de armazenamento permanente. Tente uma foto menor.');
  }

  if (isVideo && payload.size > MAX_VIDEO_BYTES) {
    throw new Error(
      'O vídeo excede o limite de 40 MB para armazenamento permanente. Envie um vídeo MP4 de até 40 MB.'
    );
  }

  const ext = isImage ? ALLOWED_IMAGE_EXT[normalizedMime] : ALLOWED_VIDEO_EXT[normalizedMime];
  const prefix = isVideo ? 'video' : 'foto';
  const filename = `${prefix}-${Date.now()}-${randomShortHex()}${ext}`;
  const mediaId = filenameToMediaId(filename);
  if (!mediaId) {
    throw new Error('Não foi possível gerar um identificador válido para o arquivo.');
  }

  const buffer = await payload.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  if (isImage) {
    const base64 = uint8ArrayToBase64(bytes);
    if (base64.length > 920000) {
      throw new Error('A imagem ficou acima do limite persistente. Tente uma foto menor em JPG.');
    }

    await setDoc(doc(db, 'mediaAssets', mediaId), {
      id: mediaId,
      filename,
      mimeType: normalizedMime,
      mediaType: 'image',
      dataBase64: base64,
      chunkCount: 0,
      size: bytes.byteLength,
      status: 'active',
      createdAt: serverTimestamp(),
      createdBy: uid,
    });
  } else {
    const chunkCount = Math.ceil(bytes.byteLength / VIDEO_CHUNK_BYTES);
    if (chunkCount < 1 || chunkCount > MAX_VIDEO_CHUNKS) {
      throw new Error('O vídeo excede o limite de 40 MB para armazenamento permanente.');
    }

    const CHUNKS_PER_BATCH = 4;
    for (let start = 0; start < chunkCount; start += CHUNKS_PER_BATCH) {
      const batch = writeBatch(db);
      for (let i = start; i < Math.min(start + CHUNKS_PER_BATCH, chunkCount); i++) {
        const slice = bytes.subarray(i * VIDEO_CHUNK_BYTES, Math.min((i + 1) * VIDEO_CHUNK_BYTES, bytes.byteLength));
        const chunkId = `c${i}`;
        batch.set(doc(db, 'mediaAssets', mediaId, 'chunks', chunkId), {
          id: chunkId,
          mediaId,
          index: i,
          dataBase64: uint8ArrayToBase64(slice),
          status: 'active',
          createdAt: serverTimestamp(),
          createdBy: uid,
        });
      }
      await batch.commit();
    }

    await setDoc(doc(db, 'mediaAssets', mediaId), {
      id: mediaId,
      filename,
      mimeType: normalizedMime,
      mediaType: 'video',
      dataBase64: '',
      chunkCount,
      size: bytes.byteLength,
      status: 'active',
      createdAt: serverTimestamp(),
      createdBy: uid,
    });
  }

  const url = `/uploads/${filename}`;
  registerUploadedBlobUrl(url, payload);

  return {
    url,
    mediaType: isVideo ? 'video' : 'image',
    mimeType: normalizedMime,
    size: bytes.byteLength,
  };
}

async function uploadMediaDirectToVercelBlob(
  payload: Blob,
  mimeType: string,
  idToken: string,
  blobMode: 'oidc' | 'token'
): Promise<UploadedMediaResult> {
  const normalizedMime = mimeType === 'image/jpg' ? 'image/jpeg' : mimeType;
  const isImage = normalizedMime in ALLOWED_IMAGE_EXT;
  const isVideo = normalizedMime in ALLOWED_VIDEO_EXT;

  if (!isImage && !isVideo) {
    throw new Error(
      'Formato não suportado. Use imagens (JPG, PNG, WebP, AVIF) ou vídeos (MP4, WebM, MOV, M4V).'
    );
  }
  if (payload.size <= 0) {
    throw new Error('Arquivo vazio ou inválido.');
  }
  if (isVideo && payload.size > MAX_VIDEO_BYTES) {
    throw new Error('O vídeo excede o limite de 40 MB. Envie um vídeo MP4 de até 40 MB.');
  }

  const ext = isImage ? ALLOWED_IMAGE_EXT[normalizedMime] : ALLOWED_VIDEO_EXT[normalizedMime];
  const prefix = isVideo ? 'video' : 'foto';
  const filename = `${prefix}-${Date.now()}-${randomShortHex()}${ext}`;

  const uploadOptions = {
    access: 'public' as const,
    handleUploadUrl: '/api/media/blob-token',
    headers: {
      Authorization: `Bearer ${idToken}`,
    },
    contentType: normalizedMime,
    multipart: payload.size > 4 * 1024 * 1024,
  };

  const blob =
    blobMode === 'oidc'
      ? await uploadPresignedToVercelBlob(`artche-media/${filename}`, payload, uploadOptions)
      : await uploadToVercelBlob(`artche-media/${filename}`, payload, uploadOptions);

  return {
    url: blob.url,
    mediaType: isVideo ? 'video' : 'image',
    mimeType: normalizedMime,
    size: payload.size,
  };
}

export async function uploadMediaFile(file: File | Blob, filename?: string): Promise<UploadedMediaResult> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Faça login com sua conta administradora para enviar arquivos.');
  }

  const initialName = filename || (file instanceof File ? file.name : 'arquivo.jpg');
  const prepared = await prepareMediaForUpload(file, initialName);
  const caps = await getBackendCapabilities();

  // Option 1 (Preferred): Upload directly to Vercel Blob CDN (supports images & videos up to 40 MB with 0 Firestore writes/reads)
  if (caps.blobEnabled && caps.blobMode !== 'none') {
    try {
      const idToken = await user.getIdToken();
      return await uploadMediaDirectToVercelBlob(
        prepared.payload,
        prepared.mimeType,
        idToken,
        caps.blobMode
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      // If the user failed auth/validation, surface immediately; only fall through on missing route in local Express dev
      if (msg && !/404|405|Failed to fetch|NetworkError/i.test(msg)) {
        throw err;
      }
    }
  }

  // Fallback 2: Express /api/media/upload backend (which also writes to Vercel Blob if BLOB_READ_WRITE_TOKEN is set on Express)
  if (caps.uploads) {
    try {
      const idToken = await user.getIdToken();
      const response = await fetch('/api/media/upload', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${idToken}`,
          'Content-Type': prepared.mimeType,
          'X-File-Name': encodeURIComponent(prepared.filename),
        },
        body: prepared.payload,
      });

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('application/json')) {
        const data = (await response.json().catch(() => ({}))) as Partial<UploadedMediaResult> & {
          error?: string;
        };

        if (response.ok && data.url) {
          if (data.url.startsWith('/uploads/')) {
            registerUploadedBlobUrl(data.url, prepared.payload);
          }
          return {
            url: data.url,
            mediaType: data.mediaType === 'video' ? 'video' : 'image',
            mimeType: data.mimeType || prepared.mimeType,
            size: data.size || prepared.payload.size,
          };
        }

        if (response.status !== 404 && response.status !== 405 && response.status !== 502 && response.status !== 503) {
          throw new Error(data.error || 'Não foi possível enviar o arquivo.');
        }
      }
    } catch (err) {
      if (err instanceof Error && !/Failed to fetch|NetworkError|Load failed/i.test(err.message)) {
        throw err;
      }
    }
  }

  return uploadMediaDirectToFirestore(prepared.payload, prepared.mimeType, user.uid);
}

export interface SiteMediaAsset {
  url: string;
  filename: string;
  folder: string;
  mediaType: 'image' | 'video';
}

export async function listSiteMediaLibrary(): Promise<SiteMediaAsset[]> {
  const user = auth.currentUser;
  if (!user) return [];

  const expressAvailable = await hasExpressMediaBackend();
  if (expressAvailable) {
    try {
      const idToken = await user.getIdToken();
      const response = await fetch('/api/media/library', {
        headers: {
          Authorization: `Bearer ${idToken}`,
        },
      });
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (response.ok && contentType.includes('application/json')) {
        const data = (await response.json().catch(() => ({}))) as { items?: SiteMediaAsset[] };
        if (Array.isArray(data.items)) {
          return data.items;
        }
      }
    } catch {
      // Fall back to direct Firestore mediaAssets listing below
    }
  }

  try {
    const snap = await getDocs(
      query(collection(db, 'mediaAssets'), where('status', '==', 'active'))
    );
    const items: Array<SiteMediaAsset & { createdMs: number }> = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data() as {
        filename?: string;
        mediaType?: string;
        mimeType?: string;
        createdAt?: { toMillis?: () => number };
      };
      const fn = typeof data.filename === 'string' ? data.filename.trim() : '';
      if (!fn) return;
      const isVid =
        data.mediaType === 'video' ||
        (typeof data.mimeType === 'string' && data.mimeType.startsWith('video/')) ||
        /\.(mp4|webm|mov|m4v)$/i.test(fn);
      items.push({
        url: `/uploads/${fn}`,
        filename: fn,
        folder: 'uploads',
        mediaType: isVid ? 'video' : 'image',
        createdMs: data.createdAt?.toMillis?.() || 0,
      });
    });

    items.sort((a, b) => b.createdMs - a.createdMs);
    return items.map(({ url, filename, folder, mediaType }) => ({
      url,
      filename,
      folder,
      mediaType,
    }));
  } catch {
    return [];
  }
}

export interface GeneratedTitleResult {
  title: string;
  suggestions: string[];
}

export async function generateProductTitleFromImage(params: {
  imageUrl: string;
  brand?: string;
  categories?: string[];
}): Promise<GeneratedTitleResult> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Faça login com sua conta administradora para gerar títulos.');
  }

  const idToken = await user.getIdToken();
  const response = await fetch('/api/ai/generate-product-title', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      imageUrl: params.imageUrl,
      brand: params.brand || '',
      categories: params.categories || [],
    }),
  });

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new Error(
      'O gerador de títulos por IA requer o servidor Node.js ativo com GEMINI_API_KEY configurada.'
    );
  }

  const data = (await response.json().catch(() => ({}))) as Partial<GeneratedTitleResult> & {
    error?: string;
  };

  if (!response.ok || !data.title) {
    throw new Error(data.error || 'Não foi possível gerar o título pela imagem.');
  }

  return {
    title: data.title,
    suggestions: Array.isArray(data.suggestions) ? data.suggestions : [],
  };
}

export async function captureVideoPosterBlob(videoFile: File): Promise<Blob | null> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(videoFile);
    const video = document.createElement('video');
    let settled = false;

    const finish = (blob: Blob | null) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(objectUrl);
      resolve(blob);
    };

    const timer = window.setTimeout(() => finish(null), 4000);

    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    video.onloadeddata = () => {
      try {
        video.currentTime = Math.min(0.2, video.duration ? video.duration * 0.1 : 0);
      } catch {
        window.clearTimeout(timer);
        finish(null);
      }
    };

    video.onseeked = () => {
      try {
        const w = video.videoWidth || 640;
        const h = video.videoHeight || 800;
        const maxDim = 900;
        const scale = Math.min(1, maxDim / Math.max(w, h));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          window.clearTimeout(timer);
          finish(null);
          return;
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(
          (blob) => {
            window.clearTimeout(timer);
            finish(blob);
          },
          'image/jpeg',
          0.84
        );
      } catch {
        window.clearTimeout(timer);
        finish(null);
      }
    };

    video.onerror = () => {
      window.clearTimeout(timer);
      finish(null);
    };

    video.src = objectUrl;
  });
}
