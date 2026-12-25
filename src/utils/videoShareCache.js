const CACHE_NAME = 'thousandpost-share-videos-v1';

// Module-level in-memory cache so navigating between routes never re-downloads
// AND iOS Safari can invoke navigator.share synchronously with a pre-built File.
const memoryFileCache = new Map();

const getSafeMimeType = (rawType = '', fileName = '') => {
  const lower = String(rawType || '').toLowerCase().split(';')[0].trim();
  if (lower.startsWith('video/') || lower.startsWith('image/')) return lower;
  return /\.(png|jpe?g|webp|gif)$/i.test(fileName) ? 'image/jpeg' : 'video/mp4';
};

const isCacheApiSupported = () => (
  typeof window !== 'undefined' && 'caches' in window && Boolean(window.caches)
);

const openVideoCache = async () => {
  if (!isCacheApiSupported()) return null;
  try {
    return await window.caches.open(CACHE_NAME);
  } catch {
    return null;
  }
};

export const getCachedShareFileSync = (url) => (url ? memoryFileCache.get(url) || null : null);

export const putCachedShareFile = async (url, blob, fileName = 'video.mp4') => {
  if (!url || !blob || blob.size === 0) return null;
  const safeType = getSafeMimeType(blob.type, fileName);
  const file = blob instanceof File && blob.type === safeType
    ? blob
    : new File([blob], fileName, { type: safeType });

  memoryFileCache.set(url, file);

  const cache = await openVideoCache();
  if (cache) {
    try {
      await cache.put(
        url,
        new Response(file, {
          headers: {
            'Content-Type': safeType,
            'Content-Length': String(file.size),
          },
        })
      );
    } catch (err) {
      // Quota exceeded or restricted browser storage: keep in-memory copy and continue
      console.warn('Could not persist video in Cache API:', err?.message || err);
    }
  }

  return file;
};

export const loadCachedShareFile = async (url, fileName = 'video.mp4') => {
  if (!url) return null;
  const inMemory = memoryFileCache.get(url);
  if (inMemory) return inMemory;

  const cache = await openVideoCache();
  if (!cache) return null;

  try {
    const matched = await cache.match(url);
    if (!matched) return null;
    const blob = await matched.blob();
    if (!blob || blob.size === 0) {
      await cache.delete(url);
      return null;
    }
    const contentType = matched.headers.get('content-type') || blob.type;
    if (String(contentType).toLowerCase().includes('text/html')) {
      await cache.delete(url);
      return null;
    }
    const safeType = getSafeMimeType(contentType, fileName);
    const file = new File([blob], fileName, { type: safeType });
    memoryFileCache.set(url, file);
    return file;
  } catch {
    return null;
  }
};

export const evictCachedShareFile = async (url) => {
  if (!url) return;
  memoryFileCache.delete(url);
  const cache = await openVideoCache();
  if (cache) {
    try {
      await cache.delete(url);
    } catch {
      // Ignore cleanup errors
    }
  }
};

/**
 * Deletes every cached video (memory + disk) that is no longer in `activeUrls`.
 * Keeps the device storage bounded to only the next queued video per account.
 */
export const pruneCachedShareFiles = async (activeUrls = []) => {
  const keepSet = new Set((activeUrls || []).filter(Boolean));

  for (const key of Array.from(memoryFileCache.keys())) {
    if (!keepSet.has(key)) {
      memoryFileCache.delete(key);
    }
  }

  const cache = await openVideoCache();
  if (!cache) return;

  try {
    const requests = await cache.keys();
    await Promise.all(
      requests.map((request) => (
        keepSet.has(request.url) ? Promise.resolve() : cache.delete(request)
      ))
    );
  } catch {
    // Ignore cleanup errors
  }
};
