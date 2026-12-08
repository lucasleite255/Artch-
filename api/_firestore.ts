import fs from 'node:fs';
import path from 'node:path';

interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId: string;
}

let cachedConfig: FirebaseAppletConfig | null = null;

function loadFirebaseConfig(): FirebaseAppletConfig {
  if (cachedConfig) return cachedConfig;

  const candidates = [
    new URL('../firebase-applet-config.json', import.meta.url),
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ];

  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as Partial<FirebaseAppletConfig>;
      if (parsed.projectId && parsed.firestoreDatabaseId) {
        cachedConfig = {
          projectId: parsed.projectId,
          firestoreDatabaseId: parsed.firestoreDatabaseId,
        };
        return cachedConfig;
      }
    } catch {
      // Try next candidate path
    }
  }

  throw new Error('Firebase configuration file not found.');
}

function getFirestoreBaseUrl(): string {
  const cfg = loadFirebaseConfig();
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    cfg.projectId
  )}/databases/${encodeURIComponent(cfg.firestoreDatabaseId)}/documents`;
}

interface FirestoreValue {
  stringValue?: string;
  booleanValue?: boolean;
  integerValue?: string;
  doubleValue?: number;
  timestampValue?: string;
  arrayValue?: { values?: FirestoreValue[] };
}

interface FirestoreDocument {
  name?: string;
  fields?: Record<string, FirestoreValue>;
}

function getDocId(docName?: string): string {
  if (!docName) return '';
  const parts = docName.split('/');
  return parts[parts.length - 1] || '';
}

function readString(field?: FirestoreValue): string {
  return typeof field?.stringValue === 'string' ? field.stringValue : '';
}

function readBoolean(field?: FirestoreValue): boolean | undefined {
  return typeof field?.booleanValue === 'boolean' ? field.booleanValue : undefined;
}

function readNumber(field?: FirestoreValue): number | undefined {
  if (typeof field?.doubleValue === 'number' && Number.isFinite(field.doubleValue)) {
    return field.doubleValue;
  }
  if (typeof field?.integerValue === 'string' && field.integerValue.trim() !== '') {
    const n = Number(field.integerValue);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function readStringArray(field?: FirestoreValue): string[] {
  const values = field?.arrayValue?.values;
  if (!Array.isArray(values)) return [];
  return values
    .map((v) => (typeof v?.stringValue === 'string' ? v.stringValue : ''))
    .filter((s) => s.length > 0);
}

function readTimestampSeconds(field?: FirestoreValue): { seconds: number } | undefined {
  const iso = field?.timestampValue;
  if (typeof iso !== 'string' || !iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  return { seconds: Math.floor(ms / 1000) };
}

export interface CatalogProductPayload {
  id: string;
  name: string;
  brand: string;
  categories: string[];
  images: string[];
  cover?: string;
  videoUrl?: string;
  coverType: 'image' | 'video';
  featuredOnHome?: boolean;
  featuredOrder?: number;
  variants: string[];
  catalogSource: string;
  status: 'active';
  createdAt?: { seconds: number };
  updatedAt?: { seconds: number };
  createdBy?: string;
}

export interface CatalogCategoryPayload {
  slug: string;
  name: string;
  description: string;
  tag: string;
  coverImage: string;
  showOnHome: boolean;
  sortOrder: number;
  isBuiltIn: boolean;
  createdAt?: { seconds: number };
  updatedAt?: { seconds: number };
  createdBy?: string;
}

export interface CatalogHeroSlidePayload {
  id: string;
  title: string;
  description: string;
  ctaLabel: string;
  ctaPath: string;
  mediaType: 'image' | 'video';
  imageUrl: string;
  mobileImageUrl?: string;
  focalPoint?: 'top' | 'center' | 'bottom' | 'left' | 'right';
  imageFit?: 'cover' | 'contain';
  videoUrl: string;
  visible: boolean;
  sortOrder: number;
  isBuiltIn: boolean;
  status: 'active';
  createdAt?: { seconds: number };
  updatedAt?: { seconds: number };
  createdBy?: string;
}

export interface CatalogRemovedPayload {
  id: string;
  name: string;
  status: 'removed' | 'purged';
  removedAt?: { seconds: number };
  removedBy: string;
}

export interface CatalogApiPayload {
  products: CatalogProductPayload[];
  categories: CatalogCategoryPayload[];
  heroSlides: CatalogHeroSlidePayload[];
  removedRecords: CatalogRemovedPayload[];
  fetchedAt: number;
}

type QueryFetchResult =
  | { ok: true; docs: FirestoreDocument[] }
  | { ok: false; status: number; quotaExceeded: boolean; message: string };

async function runPublicCollectionQuery(
  collectionId: string,
  whereClause: Record<string, unknown>
): Promise<QueryFetchResult> {
  const url = `${getFirestoreBaseUrl()}:runQuery`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId }],
          where: whereClause,
        },
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const quotaExceeded =
        res.status === 429 ||
        errText.includes('Quota exceeded') ||
        errText.includes('RESOURCE_EXHAUSTED');
      return {
        ok: false,
        status: res.status,
        quotaExceeded,
        message: quotaExceeded
          ? 'Cota diária do banco de dados excedida.'
          : `Firestore query failed (${res.status}).`,
      };
    }

    const rows = (await res.json()) as Array<{ document?: FirestoreDocument }>;
    const docs: FirestoreDocument[] = [];
    for (const row of rows) {
      if (row.document && row.document.fields) {
        docs.push(row.document);
      }
    }
    return { ok: true, docs };
  } catch (err) {
    return {
      ok: false,
      status: 503,
      quotaExceeded: false,
      message: err instanceof Error ? err.message : 'Network error querying Firestore.',
    };
  } finally {
    clearTimeout(timer);
  }
}

const CATALOG_MEMORY_TTL_MS = 120 * 1000;
const CATALOG_STALE_FALLBACK_TTL_MS = 24 * 60 * 60 * 1000;

let cachedCatalog: CatalogApiPayload | null = null;
let inFlightCatalogPromise: Promise<
  | { ok: true; payload: CatalogApiPayload; cacheStatus: 'HIT' | 'MISS' | 'STALE' }
  | { ok: false; status: number; quotaExceeded: boolean; error: string }
> | null = null;

async function fetchFreshCatalog(): Promise<
  | { ok: true; payload: CatalogApiPayload }
  | { ok: false; status: number; quotaExceeded: boolean; error: string }
> {
  const [prodRes, remRes, catRes, slideRes] = await Promise.all([
    runPublicCollectionQuery('products', {
      fieldFilter: {
        field: { fieldPath: 'status' },
        op: 'EQUAL',
        value: { stringValue: 'active' },
      },
    }),
    runPublicCollectionQuery('removedProducts', {
      fieldFilter: {
        field: { fieldPath: 'status' },
        op: 'IN',
        value: {
          arrayValue: {
            values: [{ stringValue: 'removed' }, { stringValue: 'purged' }],
          },
        },
      },
    }),
    runPublicCollectionQuery('categories', {
      fieldFilter: {
        field: { fieldPath: 'status' },
        op: 'EQUAL',
        value: { stringValue: 'active' },
      },
    }),
    runPublicCollectionQuery('heroSlides', {
      fieldFilter: {
        field: { fieldPath: 'status' },
        op: 'EQUAL',
        value: { stringValue: 'active' },
      },
    }),
  ]);

  const failures = [prodRes, remRes, catRes, slideRes].filter((r) => !r.ok);
  if (failures.length > 0) {
    const firstFail = failures[0] as Extract<QueryFetchResult, { ok: false }>;
    return {
      ok: false,
      status: firstFail.quotaExceeded ? 429 : 503,
      quotaExceeded: firstFail.quotaExceeded,
      error: firstFail.message,
    };
  }

  const prodDocs = (prodRes as Extract<QueryFetchResult, { ok: true }>).docs;
  const remDocs = (remRes as Extract<QueryFetchResult, { ok: true }>).docs;
  const catDocs = (catRes as Extract<QueryFetchResult, { ok: true }>).docs;
  const slideDocs = (slideRes as Extract<QueryFetchResult, { ok: true }>).docs;

  const products: CatalogProductPayload[] = prodDocs.map((doc) => {
    const f = doc.fields || {};
    const docId = getDocId(doc.name);
    const videoUrl = readString(f.videoUrl).trim() || undefined;
    const coverType: 'image' | 'video' =
      readString(f.coverType) === 'video' && videoUrl ? 'video' : 'image';
    const featuredOnHome = readBoolean(f.featuredOnHome);
    const featuredOrder = readNumber(f.featuredOrder);
    const cover = readString(f.cover) || undefined;
    const createdBy = readString(f.createdBy) || undefined;
    return {
      id: readString(f.id) || docId,
      name: readString(f.name),
      brand: readString(f.brand),
      categories: readStringArray(f.categories),
      images: readStringArray(f.images),
      cover,
      videoUrl,
      coverType,
      featuredOnHome,
      featuredOrder,
      variants: readStringArray(f.variants),
      catalogSource: readString(f.catalogSource) || 'admin-dashboard',
      status: 'active',
      createdAt: readTimestampSeconds(f.createdAt),
      updatedAt: readTimestampSeconds(f.updatedAt),
      createdBy,
    };
  });

  products.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));

  const removedRecords: CatalogRemovedPayload[] = remDocs.map((doc) => {
    const f = doc.fields || {};
    const docId = getDocId(doc.name);
    return {
      id: readString(f.id) || docId,
      name: readString(f.name) || docId,
      status: readString(f.status) === 'purged' ? 'purged' : 'removed',
      removedAt: readTimestampSeconds(f.removedAt),
      removedBy: readString(f.removedBy),
    };
  });

  const categories: CatalogCategoryPayload[] = catDocs.map((doc) => {
    const f = doc.fields || {};
    const docId = getDocId(doc.name);
    const slug = readString(f.slug) || docId;
    return {
      slug,
      name: readString(f.name) || slug,
      description: readString(f.description),
      tag: readString(f.tag) || `/${slug}/`,
      coverImage: readString(f.coverImage),
      showOnHome: readBoolean(f.showOnHome) !== false,
      sortOrder: readNumber(f.sortOrder) ?? 50,
      isBuiltIn: readBoolean(f.isBuiltIn) === true,
      createdAt: readTimestampSeconds(f.createdAt),
      updatedAt: readTimestampSeconds(f.updatedAt),
      createdBy: readString(f.createdBy) || undefined,
    };
  });

  const heroSlides: CatalogHeroSlidePayload[] = slideDocs.map((doc) => {
    const f = doc.fields || {};
    const docId = getDocId(doc.name);
    const id = readString(f.id) || docId;
    const videoUrl = readString(f.videoUrl).trim();
    const imageUrl = readString(f.imageUrl).trim();
    const mobileImageUrl = readString(f.mobileImageUrl).trim() || undefined;
    const rawFocal = readString(f.focalPoint);
    const focalPoint =
      rawFocal === 'top' ||
      rawFocal === 'center' ||
      rawFocal === 'bottom' ||
      rawFocal === 'left' ||
      rawFocal === 'right'
        ? rawFocal
        : undefined;
    const rawFit = readString(f.imageFit);
    const imageFit = rawFit === 'cover' || rawFit === 'contain' ? rawFit : undefined;
    const mediaType: 'image' | 'video' =
      readString(f.mediaType) === 'video' && videoUrl ? 'video' : 'image';
    return {
      id,
      title: readString(f.title),
      description: readString(f.description),
      ctaLabel: readString(f.ctaLabel) || 'Ver mais',
      ctaPath: readString(f.ctaPath) || '/catalogo/',
      mediaType,
      imageUrl,
      mobileImageUrl,
      focalPoint,
      imageFit,
      videoUrl,
      visible: readBoolean(f.visible) !== false,
      sortOrder: readNumber(f.sortOrder) ?? 50,
      isBuiltIn: readBoolean(f.isBuiltIn) === true,
      status: 'active',
      createdAt: readTimestampSeconds(f.createdAt),
      updatedAt: readTimestampSeconds(f.updatedAt),
      createdBy: readString(f.createdBy) || undefined,
    };
  });

  return {
    ok: true,
    payload: {
      products,
      categories,
      heroSlides,
      removedRecords,
      fetchedAt: Date.now(),
    },
  };
}

export async function getCachedCatalogPayload(): Promise<
  | { ok: true; payload: CatalogApiPayload; cacheStatus: 'HIT' | 'MISS' | 'STALE' }
  | { ok: false; status: number; quotaExceeded: boolean; error: string }
> {
  const now = Date.now();
  if (cachedCatalog && now - cachedCatalog.fetchedAt < CATALOG_MEMORY_TTL_MS) {
    return { ok: true, payload: cachedCatalog, cacheStatus: 'HIT' };
  }

  if (inFlightCatalogPromise) {
    return inFlightCatalogPromise;
  }

  inFlightCatalogPromise = (async () => {
    const fresh = await fetchFreshCatalog();
    if (fresh.ok) {
      cachedCatalog = fresh.payload;
      return { ok: true as const, payload: fresh.payload, cacheStatus: 'MISS' as const };
    }

    // If Firestore is throttled or temporarily down, serve last warm snapshot instead of failing!
    if (cachedCatalog && Date.now() - cachedCatalog.fetchedAt < CATALOG_STALE_FALLBACK_TTL_MS) {
      return { ok: true as const, payload: cachedCatalog, cacheStatus: 'STALE' as const };
    }

    return fresh;
  })().finally(() => {
    inFlightCatalogPromise = null;
  });

  return inFlightCatalogPromise;
}

const ALLOWED_MEDIA_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/avif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-m4v',
]);

const MAX_CDN_PROXY_BYTES = 4 * 1024 * 1024;

export function filenameToMediaIdStrict(filename: string): string | null {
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

function normalizeMimeForBrowser(mimeType: string, filename: string): string {
  const lower = mimeType.split(';')[0].trim().toLowerCase();
  if (lower === 'image/jpg') return 'image/jpeg';
  if (lower === 'video/quicktime' || lower === 'video/x-m4v') return 'video/mp4';
  if (ALLOWED_MEDIA_MIMES.has(lower)) return lower;
  const lowerName = filename.toLowerCase();
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  if (lowerName.endsWith('.avif')) return 'image/avif';
  if (lowerName.endsWith('.webm')) return 'video/webm';
  if (lowerName.endsWith('.mp4') || lowerName.endsWith('.mov') || lowerName.endsWith('.m4v')) {
    return 'video/mp4';
  }
  return 'image/jpeg';
}

export type MediaBinaryResult =
  | { status: 'ok'; buffer: Buffer; mimeType: string }
  | { status: 'not_found' }
  | { status: 'too_large' }
  | { status: 'transient_error'; quotaExceeded?: boolean };

export async function fetchFirestoreMediaBinary(filename: string): Promise<MediaBinaryResult> {
  const mediaId = filenameToMediaIdStrict(filename);
  if (!mediaId) return { status: 'not_found' };

  const docUrl = `${getFirestoreBaseUrl()}/mediaAssets/${encodeURIComponent(mediaId)}`;

  try {
    const res = await fetch(docUrl);
    if (res.status === 404 || res.status === 403) {
      return { status: 'not_found' };
    }
    if (!res.ok) {
      return { status: 'transient_error', quotaExceeded: res.status === 429 };
    }

    const doc = (await res.json()) as FirestoreDocument;
    const f = doc.fields;
    if (!f || readString(f.status) !== 'active') {
      return { status: 'not_found' };
    }

    const rawMime = readString(f.mimeType).toLowerCase();
    if (!ALLOWED_MEDIA_MIMES.has(rawMime)) {
      return { status: 'not_found' };
    }

    const mimeType = normalizeMimeForBrowser(rawMime, filename);
    const chunkCount = readNumber(f.chunkCount) ?? 0;
    const declaredSize = readNumber(f.size) ?? 0;

    if (declaredSize > MAX_CDN_PROXY_BYTES) {
      return { status: 'too_large' };
    }

    if (chunkCount > 0) {
      if (chunkCount > 8) {
        return { status: 'too_large' };
      }
      const buffers: Buffer[] = new Array(chunkCount);
      const BATCH = 4;
      for (let start = 0; start < chunkCount; start += BATCH) {
        const indices: number[] = [];
        for (let i = start; i < Math.min(start + BATCH, chunkCount); i++) {
          indices.push(i);
        }
        const results = await Promise.all(
          indices.map(async (idx) => {
            const cRes = await fetch(`${docUrl}/chunks/c${idx}`);
            if (cRes.status === 404 || cRes.status === 403) return { status: 'not_found' as const };
            if (!cRes.ok) {
              return { status: 'transient_error' as const, quotaExceeded: cRes.status === 429 };
            }
            const cDoc = (await cRes.json()) as FirestoreDocument;
            const cf = cDoc.fields;
            const b64 = cf ? readString(cf.dataBase64) : '';
            if (!cf || readString(cf.status) !== 'active' || !b64) {
              return { status: 'not_found' as const };
            }
            return { status: 'ok' as const, buf: Buffer.from(b64, 'base64') };
          })
        );
        for (let j = 0; j < indices.length; j++) {
          const item = results[j];
          if (item.status !== 'ok') {
            return item;
          }
          buffers[indices[j]] = item.buf;
        }
      }
      const combined = Buffer.concat(buffers);
      if (combined.length === 0) return { status: 'not_found' };
      if (combined.length > MAX_CDN_PROXY_BYTES) return { status: 'too_large' };
      return { status: 'ok', buffer: combined, mimeType };
    }

    const base64 = readString(f.dataBase64);
    if (!base64) return { status: 'not_found' };
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.length === 0) return { status: 'not_found' };
    if (buffer.length > MAX_CDN_PROXY_BYTES) return { status: 'too_large' };
    return { status: 'ok', buffer, mimeType };
  } catch {
    return { status: 'transient_error' };
  }
}
