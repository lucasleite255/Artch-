import { useCallback, useEffect, useState } from 'react';
import { doc, getDoc } from 'firebase/firestore';
import { db } from './firebase';

const UPLOAD_URL_PREFIX = '/uploads/';

const ALLOWED_MEDIA_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-m4v',
]);

const resolvedBlobUrlCache = new Map<string, string>();
const inFlightResolves = new Map<string, Promise<string | null>>();

let knownExpressBackend: boolean | null = null;
let expressBackendCheckPromise: Promise<boolean> | null = null;

export function filenameToMediaId(filename: string): string | null {
  const clean = filename.trim();
  if (!/^[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp|avif|mp4|webm|mov|m4v)$/i.test(clean)) {
    return null;
  }
  const mediaId = clean.toLowerCase().replace(/\./g, '-');
  if (!/^[a-zA-Z0-9_-]{2,64}$/.test(mediaId)) {
    return null;
  }
  return mediaId;
}

export function extractUploadFilename(rawUrl?: string | null): string | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed.startsWith(UPLOAD_URL_PREFIX)) return null;
  const withoutQuery = trimmed.split(/[?#]/)[0];
  const filename = withoutQuery.slice(UPLOAD_URL_PREFIX.length);
  if (!filename || filename.includes('/')) return null;
  return filenameToMediaId(filename) ? filename : null;
}

export function isUploadMediaUrl(rawUrl?: string | null): boolean {
  return extractUploadFilename(rawUrl) !== null;
}

export function normalizePlayableMime(mimeType: string, filename: string): string {
  const lower = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (lower === 'video/quicktime' || lower === 'video/x-m4v') {
    return 'video/mp4';
  }
  if (lower === 'image/jpg') {
    return 'image/jpeg';
  }
  if (ALLOWED_MEDIA_MIMES.has(lower)) {
    return lower;
  }
  const lowerName = filename.toLowerCase();
  if (lowerName.endsWith('.webm')) return 'video/webm';
  if (lowerName.endsWith('.mp4') || lowerName.endsWith('.mov') || lowerName.endsWith('.m4v')) {
    return 'video/mp4';
  }
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  if (lowerName.endsWith('.avif')) return 'image/avif';
  return 'image/jpeg';
}

export function registerUploadedBlobUrl(uploadUrl: string, blob: Blob): string {
  const trimmed = uploadUrl.trim();
  const filename = extractUploadFilename(trimmed);
  const playableType = filename ? normalizePlayableMime(blob.type, filename) : blob.type;
  const finalBlob =
    playableType && playableType !== blob.type ? new Blob([blob], { type: playableType }) : blob;
  const existing = resolvedBlobUrlCache.get(trimmed);
  if (existing) {
    return existing;
  }
  const objectUrl = URL.createObjectURL(finalBlob);
  resolvedBlobUrlCache.set(trimmed, objectUrl);
  return objectUrl;
}

export async function hasExpressMediaBackend(): Promise<boolean> {
  if (knownExpressBackend !== null) {
    return knownExpressBackend;
  }
  if (expressBackendCheckPromise) {
    return expressBackendCheckPromise;
  }

  expressBackendCheckPromise = (async () => {
    if (typeof window === 'undefined' || typeof fetch === 'undefined') {
      knownExpressBackend = false;
      return false;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch('/api/health', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
      });
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (!res.ok || !contentType.includes('application/json')) {
        knownExpressBackend = false;
        return false;
      }
      const data = (await res.json().catch(() => null)) as { ok?: boolean; uploads?: boolean } | null;
      knownExpressBackend = Boolean(data?.ok && data?.uploads);
      return knownExpressBackend;
    } catch {
      knownExpressBackend = false;
      return false;
    } finally {
      window.clearTimeout(timer);
    }
  })();

  return expressBackendCheckPromise;
}

function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const len = binary.length;
  const buffer = new ArrayBuffer(len);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function loadUploadBlobUrlFromFirestore(uploadUrl: string): Promise<string | null> {
  const trimmed = uploadUrl.trim();
  const cached = resolvedBlobUrlCache.get(trimmed);
  if (cached) {
    return cached;
  }

  const filename = extractUploadFilename(trimmed);
  if (!filename) return null;
  const mediaId = filenameToMediaId(filename);
  if (!mediaId) return null;

  const existingPromise = inFlightResolves.get(trimmed);
  if (existingPromise) {
    return existingPromise;
  }

  const resolvePromise = (async (): Promise<string | null> => {
    try {
      const assetSnap = await getDoc(doc(db, 'mediaAssets', mediaId));
      if (!assetSnap.exists()) return null;

      const data = assetSnap.data() as {
        status?: string;
        mimeType?: string;
        dataBase64?: string;
        chunkCount?: number;
      };

      if (data.status !== 'active') return null;

      const rawMime = typeof data.mimeType === 'string' ? data.mimeType.toLowerCase() : '';
      if (!ALLOWED_MEDIA_MIMES.has(rawMime)) return null;

      const playableMime = normalizePlayableMime(rawMime, filename);
      const chunkCount = typeof data.chunkCount === 'number' ? data.chunkCount : 0;

      let blob: Blob;

      if (chunkCount > 0 && chunkCount <= 85) {
        const parts: Uint8Array<ArrayBuffer>[] = new Array(chunkCount);
        const FETCH_BATCH = 6;
        for (let start = 0; start < chunkCount; start += FETCH_BATCH) {
          const indices: number[] = [];
          for (let i = start; i < Math.min(start + FETCH_BATCH, chunkCount); i++) {
            indices.push(i);
          }

          const snaps = await Promise.all(
            indices.map((idx) => getDoc(doc(db, 'mediaAssets', mediaId, 'chunks', `c${idx}`)))
          );

          for (let j = 0; j < indices.length; j++) {
            const chunkSnap = snaps[j];
            if (!chunkSnap.exists()) return null;
            const chunkData = chunkSnap.data() as { status?: string; dataBase64?: string };
            if (chunkData.status !== 'active' || typeof chunkData.dataBase64 !== 'string' || !chunkData.dataBase64) {
              return null;
            }
            parts[indices[j]] = base64ToUint8Array(chunkData.dataBase64);
          }
        }

        blob = new Blob(parts, { type: playableMime });
      } else if (typeof data.dataBase64 === 'string' && data.dataBase64.length > 0) {
        const bytes = base64ToUint8Array(data.dataBase64);
        blob = new Blob([bytes], { type: playableMime });
      } else {
        return null;
      }

      if (blob.size === 0) return null;

      const objectUrl = URL.createObjectURL(blob);
      resolvedBlobUrlCache.set(trimmed, objectUrl);
      return objectUrl;
    } catch (err) {
      console.error('Failed to resolve media from Firestore:', filename, err);
      return null;
    }
  })().finally(() => {
    inFlightResolves.delete(trimmed);
  });

  inFlightResolves.set(trimmed, resolvePromise);
  return resolvePromise;
}

export async function resolveMediaUrlAsync(rawUrl?: string | null): Promise<string> {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  if (!isUploadMediaUrl(trimmed)) return trimmed;

  const cached = resolvedBlobUrlCache.get(trimmed);
  if (cached) return cached;

  const hasBackend = await hasExpressMediaBackend();
  if (hasBackend) return trimmed;

  const blobUrl = await loadUploadBlobUrlFromFirestore(trimmed);
  return blobUrl || trimmed;
}

export interface ResolvedMediaState {
  url: string;
  resolving: boolean;
  failed: boolean;
  fallbackFromFirestore: () => void;
}

export function useResolvedMediaUrl(rawUrl?: string | null): ResolvedMediaState {
  const trimmed = (rawUrl || '').trim();
  const isUpload = isUploadMediaUrl(trimmed);

  const [state, setState] = useState<{
    source: string;
    url: string;
    resolving: boolean;
    failed: boolean;
    triedFirestore: boolean;
  }>(() => {
    if (!trimmed) {
      return { source: '', url: '', resolving: false, failed: false, triedFirestore: false };
    }
    if (!isUpload) {
      return { source: trimmed, url: trimmed, resolving: false, failed: false, triedFirestore: false };
    }
    const cached = resolvedBlobUrlCache.get(trimmed);
    if (cached) {
      return { source: trimmed, url: cached, resolving: false, failed: false, triedFirestore: true };
    }
    if (knownExpressBackend === true) {
      return { source: trimmed, url: trimmed, resolving: false, failed: false, triedFirestore: false };
    }
    return { source: trimmed, url: '', resolving: true, failed: false, triedFirestore: false };
  });

  useEffect(() => {
    let active = true;

    if (!trimmed) {
      setState({ source: '', url: '', resolving: false, failed: false, triedFirestore: false });
      return;
    }

    if (!isUpload) {
      setState({ source: trimmed, url: trimmed, resolving: false, failed: false, triedFirestore: false });
      return;
    }

    const cached = resolvedBlobUrlCache.get(trimmed);
    if (cached) {
      setState({ source: trimmed, url: cached, resolving: false, failed: false, triedFirestore: true });
      return;
    }

    if (knownExpressBackend === true) {
      setState({ source: trimmed, url: trimmed, resolving: false, failed: false, triedFirestore: false });
      return;
    }

    setState({ source: trimmed, url: '', resolving: true, failed: false, triedFirestore: false });

    void (async () => {
      const hasBackend = await hasExpressMediaBackend();
      if (!active) return;

      if (hasBackend) {
        setState({ source: trimmed, url: trimmed, resolving: false, failed: false, triedFirestore: false });
        return;
      }

      const blobUrl = await loadUploadBlobUrlFromFirestore(trimmed);
      if (!active) return;

      if (blobUrl) {
        setState({ source: trimmed, url: blobUrl, resolving: false, failed: false, triedFirestore: true });
      } else {
        setState({ source: trimmed, url: '', resolving: false, failed: true, triedFirestore: true });
      }
    })();

    return () => {
      active = false;
    };
  }, [trimmed, isUpload]);

  const fallbackFromFirestore = useCallback(() => {
    if (!trimmed || !isUpload) return;

    setState((prev) => {
      if (prev.source !== trimmed || prev.triedFirestore) {
        return prev;
      }
      return { ...prev, resolving: true, triedFirestore: true };
    });

    void loadUploadBlobUrlFromFirestore(trimmed).then((blobUrl) => {
      setState((prev) => {
        if (prev.source !== trimmed) return prev;
        if (blobUrl) {
          return { source: trimmed, url: blobUrl, resolving: false, failed: false, triedFirestore: true };
        }
        return { source: trimmed, url: '', resolving: false, failed: true, triedFirestore: true };
      });
    });
  }, [trimmed, isUpload]);

  if (state.source !== trimmed) {
    if (!trimmed) {
      return { url: '', resolving: false, failed: false, fallbackFromFirestore };
    }
    if (!isUpload) {
      return { url: trimmed, resolving: false, failed: false, fallbackFromFirestore };
    }
    const cached = resolvedBlobUrlCache.get(trimmed);
    if (cached) {
      return { url: cached, resolving: false, failed: false, fallbackFromFirestore };
    }
    if (knownExpressBackend === true) {
      return { url: trimmed, resolving: false, failed: false, fallbackFromFirestore };
    }
    return { url: '', resolving: true, failed: false, fallbackFromFirestore };
  }

  return {
    url: state.url,
    resolving: state.resolving,
    failed: state.failed,
    fallbackFromFirestore,
  };
}
