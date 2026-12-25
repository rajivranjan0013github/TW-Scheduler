import { API_BASE_URL } from '../config';
import { withHandlerPreviewHeaders } from './handlerPreview';
import { generateVideoThumbnailBlob } from './videoThumbnail';

export const formatBytes = (bytes) => {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

const parseResponseError = (status, responseText, fallbackMessage) => {
  try {
    const parsed = JSON.parse(responseText || '{}');
    if (parsed?.message) return parsed.message;
    if (parsed?.error) return parsed.error;
  } catch {
    // Ignore non-JSON error body
  }
  return status ? `${fallbackMessage} (HTTP ${status})` : fallbackMessage;
};

export const xhrRequest = ({
  url,
  method = 'POST',
  headers = {},
  body,
  onProgress,
  signal,
  fallbackError = 'Upload failed.',
}) => new Promise((resolve, reject) => {
  const xhr = new XMLHttpRequest();
  xhr.open(method, url, true);

  Object.entries(headers).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      xhr.setRequestHeader(key, String(value));
    }
  });

  if (xhr.upload && typeof onProgress === 'function') {
    xhr.upload.onprogress = (event) => {
      const total = event.lengthComputable && event.total > 0
        ? event.total
        : (typeof body?.size === 'number' ? body.size : 0);
      const loaded = Math.min(event.loaded || 0, total || event.loaded || 0);
      const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
      onProgress({ loaded, total, percent });
    };
  }

  const handleAbort = () => {
    xhr.abort();
  };

  if (signal) {
    if (signal.aborted) {
      reject(new DOMException('Upload aborted.', 'AbortError'));
      return;
    }
    signal.addEventListener('abort', handleAbort, { once: true });
  }

  const cleanup = () => {
    if (signal) signal.removeEventListener('abort', handleAbort);
  };

  xhr.onload = () => {
    cleanup();
    if (xhr.status >= 200 && xhr.status < 300) {
      if (typeof onProgress === 'function') {
        const total = typeof body?.size === 'number' ? body.size : 0;
        onProgress({ loaded: total, total, percent: 100 });
      }
      if (!xhr.responseText) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(xhr.responseText));
      } catch {
        resolve({});
      }
      return;
    }
    reject(new Error(parseResponseError(xhr.status, xhr.responseText, fallbackError)));
  };

  xhr.onerror = () => {
    cleanup();
    reject(new Error('Network error during upload. Please check your connection and try again.'));
  };

  xhr.onabort = () => {
    cleanup();
    reject(new DOMException('Upload cancelled.', 'AbortError'));
  };

  xhr.send(body);
});

/**
 * Uploads a media file with real-time byte progress.
 * Prefers direct-to-R2 presigned upload when configured, falling back to XHR multipart upload via Node.
 */
export const uploadMediaWithProgress = async ({
  file,
  token,
  campaignId = null,
  scope = null,
  folderId = '',
  caption = '',
  tags = '',
  sourceUsage = '',
  socialAccountIds = '',
  uploadBatchId = '',
  uploadBatchCreatedAt = '',
  uploadOrder,
  allowDirectUpload = true,
  onProgress,
  signal,
}) => {
  const effectiveScope = scope || (campaignId ? 'campaign' : 'personal');
  const contentType = file.type || 'application/octet-stream';
  const isVideo = contentType.startsWith('video/');

  if (allowDirectUpload) {
    try {
      const [initResponse, thumbBlob] = await Promise.all([
        fetch(`${API_BASE_URL}/api/media/direct-upload/init`, {
          method: 'POST',
          headers: withHandlerPreviewHeaders({
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          }),
          body: JSON.stringify({
            ...(campaignId ? { campaignId } : {}),
            scope: effectiveScope,
            ...(folderId ? { folderId } : {}),
            name: file.name,
            contentType,
            size: file.size,
          }),
          signal,
        }),
        isVideo ? generateVideoThumbnailBlob(file).catch(() => null) : Promise.resolve(null),
      ]);

      if (initResponse.ok) {
        const upload = await initResponse.json();
        let hasUploadedThumbnail = false;

        const thumbPromise = (thumbBlob && upload.thumbnailUploadUrl)
          ? fetch(upload.thumbnailUploadUrl, {
              method: 'PUT',
              headers: { 'Content-Type': 'image/jpeg' },
              body: thumbBlob,
              signal,
            }).then((res) => {
              if (res.ok) hasUploadedThumbnail = true;
            }).catch(() => {})
          : Promise.resolve();

        await Promise.all([
          xhrRequest({
            url: upload.uploadUrl,
            method: 'PUT',
            headers: { 'Content-Type': contentType },
            body: file,
            onProgress,
            signal,
            fallbackError: 'Direct upload to storage failed.',
          }),
          thumbPromise,
        ]);

        const completeResponse = await fetch(`${API_BASE_URL}/api/media/direct-upload/complete`, {
          method: 'POST',
          headers: withHandlerPreviewHeaders({
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          }),
          body: JSON.stringify({
            ...(campaignId ? { campaignId } : {}),
            scope: effectiveScope,
            ...(folderId ? { folderId } : {}),
            mediaId: upload.mediaId,
            name: file.name,
            contentType,
            size: file.size,
            storageKey: upload.storageKey,
            ...(hasUploadedThumbnail && upload.thumbnailStorageKey
              ? {
                  thumbnailStorageKey: upload.thumbnailStorageKey,
                  thumbnailUrl: upload.thumbnailUrl,
                }
              : {}),
            caption,
            ...(uploadBatchId ? { uploadBatchId } : {}),
            ...(uploadBatchCreatedAt ? { uploadBatchCreatedAt } : {}),
            ...(uploadOrder !== undefined ? { uploadOrder } : {}),
            tags,
            socialAccountIds,
          }),
          signal,
        });

        if (!completeResponse.ok) {
          const errBody = await completeResponse.json().catch(() => ({}));
          throw new Error(errBody.message || 'Could not finalize uploaded media.');
        }

        return await completeResponse.json();
      }
    } catch (directError) {
      if (directError?.name === 'AbortError') throw directError;
      // Fall through to Node XHR upload with real-time progress
    }
  }

  const formData = new FormData();
  formData.append('file', file);
  if (folderId) formData.append('folderId', folderId);
  if (tags) formData.append('tags', tags);
  if (caption) formData.append('caption', caption);
  if (sourceUsage) formData.append('sourceUsage', sourceUsage);
  if (uploadBatchId) formData.append('uploadBatchId', uploadBatchId);
  if (uploadBatchCreatedAt) formData.append('uploadBatchCreatedAt', uploadBatchCreatedAt);
  if (uploadOrder !== undefined) formData.append('uploadOrder', String(uploadOrder));
  if (socialAccountIds) formData.append('socialAccountIds', socialAccountIds);
  if (campaignId) formData.append('campaignId', campaignId);
  formData.append('scope', effectiveScope);

  const query = campaignId
    ? `campaignId=${encodeURIComponent(campaignId)}`
    : `scope=${encodeURIComponent(effectiveScope)}`;

  return xhrRequest({
    url: `${API_BASE_URL}/api/media/upload?${query}`,
    method: 'POST',
    headers: withHandlerPreviewHeaders({
      Authorization: `Bearer ${token}`,
    }),
    body: formData,
    onProgress,
    signal,
    fallbackError: 'Upload failed.',
  });
};
