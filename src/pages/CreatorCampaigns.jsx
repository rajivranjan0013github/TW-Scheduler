import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { API_BASE_URL } from '../config';
import { useAuth } from '../context/AuthContext';
import { AlertCircle, Calendar, CheckCircle, Copy, MoreVertical, Share2, SkipForward, TimerOff, RefreshCw, Zap, X } from 'lucide-react';
import { getMediaUrl } from '../utils/mediaUrls';
import PlatformIcon from '../components/PlatformIcon';
import { AccountAvatar } from '../components/adminDashboard/DashboardPresentation';
import { getHandlerPreviewContext, withHandlerPreviewHeaders } from '../utils/handlerPreview';
import {
  evictCachedShareFile,
  getCachedShareFileSync,
  loadCachedShareFile,
  pruneCachedShareFiles,
  putCachedShareFile,
} from '../utils/videoShareCache';

const getAssetUrl = (url) => getMediaUrl(url, { apiBaseUrl: API_BASE_URL });
const MANUAL_POST_EARLY_WINDOW_MS = 15 * 60 * 1000;
const HANDLER_DATA_REFRESH_MS = 30 * 60 * 1000;
const PULL_THRESHOLD = 60;

const copyCaptionWithoutDom = (rawText) => {
  const text = String(rawText || '').trim();
  if (!text) return;
  if (navigator.clipboard && window.isSecureContext) {
    void navigator.clipboard.writeText(text).catch(() => {});
  }
};

const copyToClipboard = (text) => {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text);
  }

  return new Promise((resolve, reject) => {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.cssText = 'position:fixed;left:-9999px;top:-9999px';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    try {
      document.execCommand('copy');
      resolve();
    } catch (error) {
      reject(error);
    } finally {
      document.body.removeChild(textarea);
    }
  });
};

export const CreatorCampaigns = () => {
  const { token } = useAuth();
  const handlerPreviewUserId = getHandlerPreviewContext()?.userId || '';
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [campaigns, setCampaigns] = useState([]);
  const [posts, setPosts] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [todayTracking, setTodayTracking] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [sharingPostId, setSharingPostId] = useState(null);
  const [markingPostId, setMarkingPostId] = useState(null);
  const [bypassingPostId, setBypassingPostId] = useState(null);
  const [openQueueMenuId, setOpenQueueMenuId] = useState(null);
  const [postedToast, setPostedToast] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [preloadMap, setPreloadMap] = useState({});
  const lastDataRefreshAtRef = useRef(0);
  const foregroundRefreshInFlightRef = useRef(false);

  // Pull-to-refresh state & refs
  const [pullDistance, setPullDistance] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const startYRef = useRef(null);
  const isReadyToPullRef = useRef(false);

  const isCreatorActionable = (post) => (
    !['posted_manual', 'published', 'published_auto', 'failed', 'cancelled'].includes(post.status)
  );
  const isAwaitingPostedDecision = (post) => (
    Boolean(post?.manualDownloadedAt) || post?.status === 'downloaded'
  );
  const getPostShareReadyStatus = (post) => (
    post?.scheduleMode === 'manual' ? 'manual_ready' : 'scheduled'
  );

  const getTodayTrackingQuery = () => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setHours(23, 59, 59, 999);
    return new URLSearchParams({
      from: start.toISOString(),
      to: end.toISOString(),
    }).toString();
  };

  const parseDateValue = (value) => {
    if (!value) return null;
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value;
    }
    const normalizedValue = typeof value === 'object' && value !== null
      ? value.iso || value.local || value.timestamp
      : value;
    const date = new Date(normalizedValue);
    return Number.isNaN(date.getTime()) ? null : date;
  };

  const formatPostTime = (value) => {
    const date = parseDateValue(value);
    if (!date) return '--:--';
    const hours = date.getHours();
    const minutes = date.getMinutes();
    const period = hours >= 12 ? 'PM' : 'AM';
    const hour12 = hours % 12 || 12;
    return minutes === 0
      ? `${hour12}${period}`
      : `${hour12}:${String(minutes).padStart(2, '0')}${period}`;
  };

  const getPostDisplayPublishedAt = (post) => post?.publishedAt || post?.manualPostedAt;

  const isTodayDate = (value) => {
    const date = parseDateValue(value);
    if (!date) return false;
    const today = new Date();
    return date.getFullYear() === today.getFullYear()
      && date.getMonth() === today.getMonth()
      && date.getDate() === today.getDate();
  };

  const formatCooldownRemaining = (remainingMs) => {
    const totalMinutes = Math.max(1, Math.ceil(remainingMs / (60 * 1000)));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
    if (hours > 0) return `${hours}h`;
    return `${minutes}m`;
  };

  const getPostingCooldown = (post = null) => {
    if (!post) {
      return { isLocked: false, remainingMs: 0, label: '' };
    }
    if (post?.cooldownBypassGrantedAt && !post?.cooldownBypassUsedAt) {
      return { isLocked: false, remainingMs: 0, label: '', isBypassed: true };
    }
    const scheduledDate = parseDateValue(post?.scheduledAt);
    if (!scheduledDate) {
      return { isLocked: false, remainingMs: 0, label: '' };
    }
    if (!nowMs) {
      return { isLocked: true, remainingMs: 0, label: 'Checking availability' };
    }
    // Queue scheduledAt is the single source of truth (unlocks 15 min before scheduled time)
    const unlocksAt = scheduledDate.getTime() - MANUAL_POST_EARLY_WINDOW_MS;
    const remainingMs = unlocksAt - nowMs;
    if (remainingMs <= 0) {
      return { isLocked: false, remainingMs: 0, label: '' };
    }
    return {
      isLocked: true,
      remainingMs,
      label: `Available in ${formatCooldownRemaining(remainingMs)}`,
    };
  };

  const fetchTodayTracking = useCallback((headers, { force = false } = {}) => {
    const query = getTodayTrackingQuery();
    return queryClient.fetchQuery({
      queryKey: ['creator', handlerPreviewUserId, 'today-tracking', query],
      queryFn: async () => {
        const response = await fetch(`${API_BASE_URL}/api/scheduler/creator/today-tracking?${query}`, { headers });
        const contentType = response.headers.get('content-type') || '';
        if (!response.ok || !contentType.includes('application/json')) {
          return { accounts: {} };
        }
        try {
          return await response.json();
        } catch (error) {
          console.warn('Creator tracking response was not valid JSON:', error);
          return { accounts: {} };
        }
      },
      staleTime: force ? 0 : 60 * 1000,
    });
  }, [handlerPreviewUserId, queryClient]);

  const updatePostInList = (updatedPost) => {
    setPosts((current) => current.map((post) => (
      post._id === updatedPost._id ? updatedPost : post
    )));
  };

  const markPostDownloaded = async (post) => {
    const response = await fetch(`${API_BASE_URL}/api/scheduler/${post._id}/downloaded`, {
      method: 'POST',
      headers: withHandlerPreviewHeaders({ Authorization: `Bearer ${token}` }),
    });
    if (response.ok) {
      const updatedPost = await response.json();
      updatePostInList(updatedPost);
      void queryClient.invalidateQueries({ queryKey: ['creator'] });
      void queryClient.invalidateQueries({ queryKey: ['scheduler'] });
      return updatedPost;
    }
    const data = await response.json().catch(() => ({}));
    throw new Error(data.message || 'Could not prepare this post for sharing.');
  };

  const handleCopyCaption = async (post) => {
    const text = post.caption?.trim();
    if (!text) {
      alert('No caption or description is attached to this post.');
      return false;
    }

    try {
      await copyToClipboard(text);
      return true;
    } catch (err) {
      console.warn('Caption copy failed:', err);
      alert('Could not copy the caption. Please select and copy it manually.');
      return false;
    }
  };

  const getMediaFileName = (media) => {
    const rawName = media?.name || media?.url?.split('/').pop()?.split('?')[0] || 'creator-video.mp4';
    return rawName.includes('.') ? rawName : `${rawName}.mp4`;
  };

  const handleSharePost = async (post, cooldown = {}) => {
    if (cooldown.isLocked) {
      setPostedToast({
        type: 'pending',
        message: `This post is scheduled for later. You can share it in ${formatCooldownRemaining(cooldown.remainingMs)}.`,
      });
      return;
    }

    const media = post.mediaIds?.[0];
    if (!media?.url) {
      setPostedToast({
        type: 'pending',
        message: 'No video is attached to this post.',
      });
      return;
    }

    setSharingPostId(post._id);

    try {
      const fileName = getMediaFileName(media);

      // Helper to fetch the video directly from R2 (with backend fallbacks)
      const fetchVideoBlob = async () => {
        const candidateUrls = [
          getAssetUrl(media.url),
          media._id ? `${API_BASE_URL}/api/media/${media._id}/download` : null,
          getMediaUrl(media.url, { apiBaseUrl: API_BASE_URL, proxy: true }),
        ].filter(Boolean);

        for (const candidateUrl of candidateUrls) {
          try {
            const res = await fetch(
              candidateUrl,
              candidateUrl.includes('/api/media/') && candidateUrl.endsWith('/download')
                ? { headers: withHandlerPreviewHeaders({ Authorization: `Bearer ${token}` }) }
                : undefined
            );
            if (!res.ok) continue;
            const contentType = (res.headers.get('content-type') || '').toLowerCase();
            if (contentType.includes('text/html')) continue;
            const candidateBlob = await res.blob();
            if (candidateBlob && candidateBlob.size > 0 && !String(candidateBlob.type || '').includes('text/html')) {
              return candidateBlob;
            }
          } catch {
            // Try next candidate URL
          }
        }
        return null;
      };

      const markDownloadedOptimistically = async (targetPost) => {
        const previousSnapshot = { ...targetPost };
        updatePostInList({
          ...targetPost,
          manualDownloadedAt: targetPost.manualDownloadedAt || new Date().toISOString(),
          status: targetPost.status === 'manual_ready' ? 'downloaded' : targetPost.status,
        });
        try {
          return await markPostDownloaded(targetPost);
        } catch (dlErr) {
          // Only revert if the server explicitly rejected the transition
          updatePostInList(previousSnapshot);
          setPostedToast({
            type: 'pending',
            message: dlErr.message || 'Could not update post status after sharing.',
          });
          return null;
        }
      };

      const canNativeShare = typeof navigator.share === 'function' && window.isSecureContext;

      // 1. If we already have the blob preloaded in memory, invoke navigator.share SYNCHRONOUSLY before any `await`
      //    so iOS/Android Safari preserves the user gesture and opens the Share Sheet directly.
      if (canNativeShare) {
        const resolvedAssetUrl = getAssetUrl(media.url);
        const cachedFile = getCachedShareFileSync(resolvedAssetUrl);

        if (cachedFile) {
          try {
            if (!navigator.canShare || navigator.canShare({ files: [cachedFile] })) {
              // Copy caption FIRST (synchronously, no await, no DOM focus change) so iOS Safari
              // doesn't block clipboard.writeText after navigator.share consumes the gesture.
              copyCaptionWithoutDom(post.caption);
              // Invoke navigator.share immediately with the pre-built File (zero allocation on tap)
              const sharePromise = navigator.share({
                files: [cachedFile],
                title: fileName,
                text: post.caption || '',
              });
              void markDownloadedOptimistically(post);
              await sharePromise;
              return;
            }
          } catch (fileShareError) {
            if (fileShareError.name === 'AbortError') return;
            // Retry with files-only payload (some iOS Safari versions reject text + files together)
            try {
              copyCaptionWithoutDom(post.caption);
              const retryPromise = navigator.share({ files: [cachedFile] });
              void markDownloadedOptimistically(post);
              await retryPromise;
              return;
            } catch (retryError) {
              if (retryError.name === 'AbortError') return;
              throw retryError;
            }
          }
          // If navigator.canShare({ files }) returned false, fall back to URL share
          await markPostDownloaded(post);
          await navigator.share({
            title: fileName,
            text: post.caption || '',
            url: getAssetUrl(media.url),
          });
          return;
        }

        // 2. Blob wasn't ready yet: fetch it from R2, cache it, and attempt the Share Sheet.
        //    Do NOT fall back to <a download> on iOS/mobile (which opens the Quick Look file preview screen).
        setPostedToast({
          type: 'pending',
          message: `Preparing "${fileName}" for sharing…`,
        });
        const fetchedBlob = await fetchVideoBlob();
        if (!fetchedBlob) {
          throw new Error('Could not download the video file. Please try again.');
        }

        const file = await putCachedShareFile(resolvedAssetUrl, fetchedBlob, fileName);
        setPreloadMap((prev) => ({ ...prev, [media.url]: { status: 'ready', percent: 100 } }));
        if (!navigator.canShare || navigator.canShare({ files: [file] })) {
          try {
            copyCaptionWithoutDom(post.caption);
            const sharePromise = navigator.share({
              files: [file],
              title: fileName,
              text: post.caption || '',
            });
            void markDownloadedOptimistically(post);
            await sharePromise;
            return;
          } catch (shareErr) {
            if (shareErr.name === 'AbortError') return;
            // Browser expired the user gesture during the download; the blob is now cached,
            // so the very next tap will open the Share Sheet instantaneously & synchronously!
            if (shareErr.name === 'NotAllowedError') {
              setPostedToast({
                type: 'marked',
                message: 'Video ready! Tap Share again to open the Share Sheet.',
              });
              return;
            }
            throw shareErr;
          }
        }

        // Native file sharing unsupported on this browser: share URL directly
        await markPostDownloaded(post);
        await navigator.share({
          title: fileName,
          text: post.caption || '',
          url: getAssetUrl(media.url),
        });
        return;
      }

      // 3. Desktop fallback (no navigator.share): fetch real video blob directly from R2 and save file
      await markPostDownloaded(post);
      const downloadBlob = await fetchVideoBlob();
      if (!downloadBlob) {
        throw new Error('Could not download the video file. Please try again.');
      }

      const objectUrl = URL.createObjectURL(downloadBlob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
      setPostedToast({
        type: 'marked',
        message: `Downloaded "${fileName}"${post.caption?.trim() ? ' (caption copied)' : ''}. Post it manually, then tap Mark Posted.`,
      });
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.error('Share failed:', err);
        setPostedToast({
          type: 'pending',
          message: err.message || 'Could not download or share this video.',
        });
      }
    } finally {
      setSharingPostId(null);
    }
  };

  const handleMarkManualPosted = async (post) => {
    if (!isAwaitingPostedDecision(post)) {
      setPostedToast({
        type: 'pending',
        message: 'Share or download this queued video first. Mark Posted appears after it is downloaded.',
      });
      return;
    }

    setMarkingPostId(post._id);
    setPostedToast(null);
    try {
      const postForCheck = post;
      const postAccounts = getPostAccounts(postForCheck);
      const connectedMetaAccountIds = postAccounts
        .filter((account) => ['facebook', 'instagram'].includes(account?.platform))
        .filter((account) => account?.isConnected !== false && account?.status !== 'manual_only')
        .map(getAccountId)
        .filter(Boolean);
      const headers = withHandlerPreviewHeaders({ Authorization: `Bearer ${token}` });

      const response = await fetch(`${API_BASE_URL}/api/scheduler/${post._id}/manual-posted`, {
        method: 'POST',
        headers: withHandlerPreviewHeaders({
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        }),
        body: JSON.stringify({ manualPostUrl: '' }),
      });
      const data = await response.json();
      if (!response.ok) {
        if (response.status === 409) {
          const trackingData = await fetchTodayTracking(headers, { force: true });
          setTodayTracking(trackingData.accounts || {});
          setPostedToast({
            type: 'pending',
            message: data.message || 'No live post detected yet. Post this video first, then tap Mark Posted again.',
          });
          return;
        }
        throw new Error(data.message || 'Could not mark this post as posted.');
      }
      updatePostInList(data);
      const postedMediaUrl = post.mediaIds?.[0]?.url ? getAssetUrl(post.mediaIds[0].url) : '';
      if (postedMediaUrl) void evictCachedShareFile(postedMediaUrl);
      const trackingData = await fetchTodayTracking(headers, { force: true });
      setTodayTracking(trackingData.accounts || {});
      setPostedToast({
        type: 'marked',
        message: connectedMetaAccountIds.length > 0
          ? 'Live post detected. Next video is ready.'
          : 'Manual post time saved. Next video is ready.',
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['creator'] }),
        queryClient.invalidateQueries({ queryKey: ['scheduler'] }),
        queryClient.invalidateQueries({ queryKey: ['dashboard'] }),
      ]);
    } catch (err) {
      setPostedToast({ type: 'pending', message: err.message || 'Could not mark this post as posted.' });
    } finally {
      setMarkingPostId(null);
    }
  };

  const handleConfirmPostedOverride = async (post) => {
    const confirmed = window.confirm(
      'Confirm that this post is already live. Provider verification will be bypassed and the queue will move to the next post.'
    );
    if (!confirmed) return;

    setMarkingPostId(post._id);
    setOpenQueueMenuId(null);
    try {
      const response = await fetch(`${API_BASE_URL}/api/scheduler/${post._id}/manual-posted-override`, {
        method: 'POST',
        headers: withHandlerPreviewHeaders({ Authorization: `Bearer ${token}` }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Could not confirm this post manually.');

      updatePostInList(data);
      const overrideMediaUrl = post.mediaIds?.[0]?.url ? getAssetUrl(post.mediaIds[0].url) : '';
      if (overrideMediaUrl) void evictCachedShareFile(overrideMediaUrl);
      const headers = withHandlerPreviewHeaders({ Authorization: `Bearer ${token}` });
      const trackingData = await fetchTodayTracking(headers, { force: true });
      setTodayTracking(trackingData.accounts || {});
      setPostedToast({
        type: 'marked',
        message: 'Post confirmed manually. The next queue item is ready.',
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['creator'] }),
        queryClient.invalidateQueries({ queryKey: ['scheduler'] }),
        queryClient.invalidateQueries({ queryKey: ['dashboard'] }),
      ]);
    } catch (err) {
      setPostedToast({ type: 'pending', message: err.message || 'Could not confirm this post manually.' });
    } finally {
      setMarkingPostId(null);
    }
  };

  const handleCooldownBypass = async (post) => {
    const confirmed = window.confirm(
      'Allow this post to be shared before its scheduled time? The exception will be consumed when the post is shared.'
    );
    if (!confirmed) return;

    setBypassingPostId(post._id);
    setOpenQueueMenuId(null);
    try {
      const response = await fetch(`${API_BASE_URL}/api/scheduler/${post._id}/cooldown-bypass`, {
        method: 'POST',
        headers: withHandlerPreviewHeaders({ Authorization: `Bearer ${token}` }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Could not bypass the cooldown for this post.');

      updatePostInList(data);
      setPostedToast({
        type: 'verified',
        message: 'One-time cooldown bypass enabled for this post.',
      });
    } catch (err) {
      alert(err.message);
    } finally {
      setBypassingPostId(null);
    }
  };

  const handleNotPosted = (post) => {
    setPostedToast(null);
    const shareReadyPost = {
      ...post,
      status: getPostShareReadyStatus(post),
      manualDownloadedAt: null,
      manualPostedAt: null,
      manualPostUrl: '',
      publishSource: null,
    };
    updatePostInList(shareReadyPost);

    fetch(`${API_BASE_URL}/api/scheduler/${post._id}/not-posted`, {
      method: 'POST',
      headers: withHandlerPreviewHeaders({ Authorization: `Bearer ${token}` }),
    })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || 'Could not reset this post.');
        updatePostInList(data);
        void queryClient.invalidateQueries({ queryKey: ['creator'] });
        void queryClient.invalidateQueries({ queryKey: ['scheduler'] });
      })
      .catch((err) => {
        alert(err.message);
        updatePostInList(shareReadyPost);
      });
  };

  const loadData = useCallback(async (opts = {}) => {
    if (!opts.silent) {
      setLoading(true);
    }
    setError('');
    try {
      const headers = withHandlerPreviewHeaders({ Authorization: `Bearer ${token}` });
      const fetchJson = async (url) => {
        const response = await fetch(url, { headers });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.message || `Request failed: ${response.status}`);
        }
        return response.json();
      };

      if (opts.force) {
        await queryClient.invalidateQueries({ queryKey: ['creator'] });
      }

      const [campData, postData, trackingData, accountsData] = await Promise.all([
        queryClient.fetchQuery({
          queryKey: ['creator', handlerPreviewUserId, 'campaigns'],
          queryFn: () => fetchJson(`${API_BASE_URL}/api/accounts/creator/campaigns`),
          staleTime: opts.force ? 0 : 2 * 60 * 1000,
        }),
        queryClient.fetchQuery({
          queryKey: ['creator', handlerPreviewUserId, 'posts'],
          queryFn: () => fetchJson(`${API_BASE_URL}/api/scheduler/creator/posts`),
          staleTime: opts.force ? 0 : 20 * 1000,
        }),
        fetchTodayTracking(headers, { force: opts.force }),
        queryClient.fetchQuery({
          queryKey: ['creator', handlerPreviewUserId, 'accounts'],
          queryFn: () => fetchJson(`${API_BASE_URL}/api/accounts`),
          staleTime: opts.force ? 0 : 60 * 1000,
        }).catch(() => []),
      ]);

      setCampaigns(Array.isArray(campData) ? campData : []);
      setPosts(Array.isArray(postData) ? postData : []);
      setAccounts(Array.isArray(accountsData) ? accountsData : []);
      setTodayTracking(trackingData.accounts || {});
      lastDataRefreshAtRef.current = Date.now();
    } catch (err) {
      setError(err.message);
    } finally {
      if (!opts.silent) {
        setLoading(false);
      }
    }
  }, [fetchTodayTracking, handlerPreviewUserId, queryClient, token]);

  const handleTouchStart = (e) => {
    if (isRefreshing) return;
    const mainElement = e.currentTarget.closest('main');
    const isAtTop = !mainElement || mainElement.scrollTop <= 0;
    if (isAtTop) {
      startYRef.current = e.touches[0].clientY;
      isReadyToPullRef.current = true;
      setIsDragging(true);
    } else {
      isReadyToPullRef.current = false;
    }
  };

  const handleTouchMove = (e) => {
    if (!isReadyToPullRef.current || isRefreshing) return;
    const currentY = e.touches[0].clientY;
    const diffY = currentY - startYRef.current;
    if (diffY > 0) {
      const distance = Math.min(diffY * 0.4, 80);
      setPullDistance(distance);
    }
  };

  const handleTouchEnd = async () => {
    if (!isReadyToPullRef.current) return;
    setIsDragging(false);
    isReadyToPullRef.current = false;
    startYRef.current = null;

    if (pullDistance >= PULL_THRESHOLD) {
      setIsRefreshing(true);
      setPullDistance(50);
      try {
        await loadData({ silent: true, force: true });
      } catch (err) {
        console.error('Pull to refresh failed:', err);
      } finally {
        setIsRefreshing(false);
        setPullDistance(0);
      }
    } else {
      setPullDistance(0);
    }
  };

  useEffect(() => {
    let active = true;
    const fetchInitialData = async () => {
      try {
        await loadData();
      } catch (err) {
        if (active) setError(err.message);
      }
    };

    if (token) {
      void fetchInitialData();
    }
    return () => {
      active = false;
    };
  }, [loadData, token]);

  useEffect(() => {
    const refreshStaleHandlerData = () => {
      if (!token || document.visibilityState === 'hidden') return;
      if (!lastDataRefreshAtRef.current || foregroundRefreshInFlightRef.current) return;
      if (Date.now() - lastDataRefreshAtRef.current < HANDLER_DATA_REFRESH_MS) return;

      foregroundRefreshInFlightRef.current = true;
      setIsRefreshing(true);
      void loadData({ silent: true, force: true }).finally(() => {
        foregroundRefreshInFlightRef.current = false;
        setIsRefreshing(false);
      });
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refreshStaleHandlerData();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', refreshStaleHandlerData);
    const intervalId = window.setInterval(refreshStaleHandlerData, 60 * 1000);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', refreshStaleHandlerData);
      window.clearInterval(intervalId);
    };
  }, [loadData, token]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!postedToast) return undefined;
    const timer = window.setTimeout(() => setPostedToast(null), 4500);
    return () => window.clearTimeout(timer);
  }, [postedToast]);

  const getIdValue = (value) => (typeof value === 'object' && value !== null ? value._id : value);
  const getAccountId = (account) => String(getIdValue(account) || '');
  const getChannelAccountIds = (channel) => (
    [
      channel?.socialAccountId,
      channel?.matchedAccountId,
      channel?._id,
    ].map(getAccountId).filter(Boolean)
  );

  const allCampaigns = useMemo(() => {
    const list = [...campaigns];
    const coveredAccountIds = new Set(
      campaigns.flatMap((c) => (c.channels || []).flatMap(getChannelAccountIds))
    );
    const personalChannels = accounts
      .filter((acc) => !coveredAccountIds.has(String(acc._id)) && acc.isConnected !== false)
      .map((acc) => ({
        _id: `personal-${acc._id}`,
        socialAccountId: acc._id,
        platform: acc.platform,
        username: acc.username,
        name: acc.name || acc.displayName || acc.username || 'Personal Channel',
        avatarUrl: acc.avatarUrl || acc.profilePictureUrl,
        isConnected: acc.isConnected !== false,
        status: acc.status || 'connected',
        tokenStatus: acc.tokenStatus,
        isVerified: acc.isVerified,
      }));

    if (personalChannels.length > 0) {
      list.push({
        _id: 'personal',
        name: 'Personal Channels',
        status: 'active',
        channels: personalChannels,
      });
    }
    return list;
  }, [campaigns, accounts]);

  const assignedCampaigns = allCampaigns.filter((camp) => (camp.channels || []).length > 0);
  const creatorQueuePosts = posts.filter((post) => (
    !['failed', 'cancelled'].includes(post.status)
  ));
  const actionableManualPosts = posts
    .filter((p) => ['manual', 'hybrid'].includes(p.scheduleMode) && isCreatorActionable(p))
    .sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt));
  const nextQueuedPost = actionableManualPosts[0] || null;
  const getCampaignCreatorPosts = (campaignId) => {
    if (campaignId === 'personal') {
      return creatorQueuePosts.filter((post) => {
        const campId = getIdValue(post.campaignId);
        return !campId || campId === 'personal';
      });
    }
    return creatorQueuePosts.filter((post) => String(getIdValue(post.campaignId)) === String(campaignId));
  };

  const getPrimaryMedia = (post) => post.mediaIds?.[0] || null;
  const getPostAccounts = (post) => (
    (post.socialAccountIds || []).length > 0
      ? post.socialAccountIds
      : post.campaignChannelIds || []
  );
  const getAccountLabel = (account) => account?.username || account?.name || account?.handle || account?.requestedHandle || 'Account';
  const shouldShowManualPostedTimes = (account) => (
    ['manual_only', 'pending_verification', 'disconnected'].includes(account?.status)
    || account?.isVerified === false
    || account?.isConnected === false
  );
  const getChannelConnectionNotice = (account) => {
    if (['expired', 'reauth_required'].includes(account?.tokenStatus)) {
      return { label: 'Token expired', detail: 'Reconnect this channel to resume posting.' };
    }
    if (account?.status === 'disconnected' || account?.isConnected === false) {
      return { label: 'Channel disconnected', detail: 'Reconnect this channel to resume posting.' };
    }
    if (['manual_only', 'pending_verification'].includes(account?.status) || account?.isVerified === false) {
      return { label: 'Needs verification', detail: 'Verify this channel before automatic posting.' };
    }
    return null;
  };

  const campaignConnectionIssues = assignedCampaigns.flatMap((camp) => (
    (camp.channels || []).map((channel) => ({
      camp,
      channel,
      notice: getChannelConnectionNotice(channel),
    })).filter((item) => item.notice)
  ));
  const getManualPostedToday = (items = []) => (
    items
      .filter((post) => post.status === 'posted_manual' && isTodayDate(post.manualPostedAt))
      .map((post) => ({
        id: `manual-${post._id}`,
        platform: getPostAccounts(post)?.[0]?.platform || '',
        publishedAt: post.manualPostedAt,
        manualPostedAt: post.manualPostedAt,
        source: 'manual',
      }))
  );
  const getLatestManualPostedAt = (items = []) => (
    items
      .filter((post) => post.status === 'posted_manual')
      .map((post) => parseDateValue(post.manualPostedAt))
      .filter(Boolean)
      .sort((a, b) => b.getTime() - a.getTime())[0] || null
  );
  const getAccountQueueGroups = (camp) => {
    const campaignPosts = getCampaignCreatorPosts(camp._id);
    const groups = new Map();
    const groupAliasMap = new Map();

    (camp.channels || []).forEach((channel) => {
      const channelAccountIds = getChannelAccountIds(channel);
      const accountId = channelAccountIds[0];
      if (!accountId) return;
      groups.set(accountId, {
        accountId,
        account: channel,
        posts: [],
      });
      channelAccountIds.forEach((aliasId) => {
        groupAliasMap.set(aliasId, accountId);
      });
    });

    campaignPosts.forEach((post) => {
      const postAccounts = getPostAccounts(post);
      postAccounts.forEach((account) => {
        const accountId = getAccountId(account);
        if (!accountId) return;
        const groupId = groupAliasMap.get(accountId) || accountId;
        const incomingAccount = typeof account === 'object' && account !== null
          ? (account.socialAccountId && typeof account.socialAccountId === 'object' ? account.socialAccountId : account)
          : null;

        if (!groups.has(groupId)) {
          groups.set(groupId, {
            accountId: groupId,
            account: incomingAccount || { _id: accountId },
            posts: [],
          });
          groupAliasMap.set(accountId, groupId);
        } else {
          const existing = groups.get(groupId);
          const existingAvatar = existing.account?.avatarUrl || existing.account?.profilePictureUrl || existing.account?.picture;
          const incomingAvatar = account?.avatarUrl || account?.profilePictureUrl || account?.picture;
          if (!existingAvatar && incomingAvatar) {
            existing.account = {
              ...existing.account,
              avatarUrl: incomingAvatar,
            };
          }
        }
        groups.get(groupId).posts.push(post);
      });
    });

    return Array.from(groups.values())
      .map((group) => {
        const sortedPosts = [...group.posts].sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt));
        const actionableQueue = sortedPosts.filter(isCreatorActionable);
        return {
          ...group,
          posts: sortedPosts,
          actionableQueue,
          nextPost: actionableQueue[0] || null,
        };
      })
      .filter(Boolean);
  };
  const nextShareMedia = !isAwaitingPostedDecision(nextQueuedPost)
    ? getPrimaryMedia(nextQueuedPost || {})
    : null;
  const campaignQueueViews = assignedCampaigns.map((camp) => ({
    camp,
    accountQueues: getAccountQueueGroups(camp),
  }));

  // Collect ONLY the single next actionable manual video for each visible account card (never the whole backlog)
  const nextQueueMediaList = [];
  const keepCacheUrls = [];
  const seenPreloadUrls = new Set();
  const seenKeepUrls = new Set();
  campaignQueueViews.forEach(({ accountQueues }) => {
    accountQueues.forEach((group) => {
      const nextPost = group.nextPost;
      if (!nextPost || nextPost.scheduleMode === 'auto') return;
      const media = getPrimaryMedia(nextPost);
      if (!media?.url) return;
      // Keep videos in cache while awaiting Not Posted / Mark as Posted so tapping Not Posted never re-downloads!
      if (!seenKeepUrls.has(media.url)) {
        seenKeepUrls.add(media.url);
        keepCacheUrls.push(media.url);
      }
      if (isAwaitingPostedDecision(nextPost)) return;
      if (!seenPreloadUrls.has(media.url)) {
        seenPreloadUrls.add(media.url);
        nextQueueMediaList.push({ url: media.url, name: getMediaFileName(media) });
      }
    });
  });
  const preloadUrlsKey = nextQueueMediaList.map((item) => `${item.url}::${item.name}`).join('|');
  const keepCacheUrlsKey = keepCacheUrls.join('|');

  useEffect(() => {
    // NEVER prune the disk cache while posts/campaigns are still loading or errored —
    // otherwise reopening the app sees an empty queue on render #1 and deletes every cached video!
    if (loading || error) {
      return;
    }
    const keepResolvedUrls = keepCacheUrlsKey
      ? keepCacheUrlsKey.split('|').filter(Boolean).map((url) => getAssetUrl(url))
      : [];
    void pruneCachedShareFiles(keepResolvedUrls);
  }, [keepCacheUrlsKey, loading, error]);

  useEffect(() => {
    if (!preloadUrlsKey) {
      return undefined;
    }

    const items = preloadUrlsKey.split('|').filter(Boolean).map((entry) => {
      const sepIdx = entry.indexOf('::');
      return {
        url: sepIdx >= 0 ? entry.slice(0, sepIdx) : entry,
        name: sepIdx >= 0 ? entry.slice(sepIdx + 2) : 'video.mp4',
      };
    });

    let cancelled = false;
    let activeXhr = null;

    const downloadOne = async (item) => {
      if (cancelled) return;
      const assetUrl = getAssetUrl(item.url);

      // 1. Check module memory + persistent Cache API disk cache first (0 bytes from R2!)
      const existingFile = await loadCachedShareFile(assetUrl, item.name);
      if (cancelled) return;
      if (existingFile) {
        setPreloadMap((prev) => ({
          ...prev,
          [item.url]: { status: 'ready', percent: 100 },
        }));
        return;
      }

      // 2. Not cached yet: download directly from R2 with live progress and persist to disk
      await new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        activeXhr = xhr;
        xhr.open('GET', assetUrl, true);
        xhr.responseType = 'blob';

        setPreloadMap((prev) => ({
          ...prev,
          [item.url]: { status: 'loading', percent: 0 },
        }));

        xhr.onprogress = (event) => {
          if (cancelled || !event.lengthComputable || event.total <= 0) return;
          const percent = Math.min(99, Math.round((event.loaded / event.total) * 100));
          setPreloadMap((prev) => ({
            ...prev,
            [item.url]: { status: 'loading', percent },
          }));
        };

        xhr.onload = () => {
          if (cancelled) {
            resolve();
            return;
          }
          const blob = xhr.response;
          const contentType = String(xhr.getResponseHeader('content-type') || blob?.type || '').toLowerCase();
          if (xhr.status >= 200 && xhr.status < 300 && blob && blob.size > 0 && !contentType.includes('text/html')) {
            void putCachedShareFile(assetUrl, blob, item.name).finally(() => {
              if (!cancelled) {
                setPreloadMap((prev) => ({
                  ...prev,
                  [item.url]: { status: 'ready', percent: 100 },
                }));
              }
              resolve();
            });
          } else {
            setPreloadMap((prev) => ({
              ...prev,
              [item.url]: { status: 'error', percent: 0 },
            }));
            resolve();
          }
        };

        xhr.onerror = () => {
          if (!cancelled) {
            setPreloadMap((prev) => ({
              ...prev,
              [item.url]: { status: 'error', percent: 0 },
            }));
          }
          resolve();
        };

        xhr.onabort = () => resolve();
        xhr.send();
      });
    };

    const runQueue = async () => {
      for (const item of items) {
        if (cancelled) break;
        await downloadOne(item);
      }
    };

    void runQueue();

    return () => {
      cancelled = true;
      if (activeXhr) activeXhr.abort();
    };
  }, [preloadUrlsKey]);

  return (
    <div 
      className="p-3 sm:p-4 md:p-6 pb-24 text-white min-h-screen bg-black"
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
    >
      {postedToast && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 animate-in fade-in slide-in-from-top-4 duration-300 max-w-[90vw] sm:max-w-md">
          <div className={`flex items-center gap-2.5 px-4 py-3 rounded-2xl border text-xs sm:text-sm font-semibold shadow-2xl backdrop-blur-xl ${
            postedToast.type === 'verified' || postedToast.type === 'marked'
              ? 'border-emerald-500/35 bg-[#0a1710]/95 text-emerald-200 shadow-emerald-950/40'
              : postedToast.type === 'pending'
              ? 'border-amber-500/35 bg-[#17130a]/95 text-amber-200 shadow-amber-950/40'
              : 'border-white/15 bg-[#121215]/95 text-white shadow-black/60'
          }`}>
            {postedToast.type === 'verified' || postedToast.type === 'marked' ? (
              <CheckCircle className="h-4.5 w-4.5 text-emerald-400 shrink-0" />
            ) : postedToast.type === 'pending' ? (
              <AlertCircle className="h-4.5 w-4.5 text-amber-400 shrink-0" />
            ) : null}
            <span className="min-w-0 flex-1 leading-snug">{postedToast.message}</span>
            <button
              type="button"
              onClick={() => setPostedToast(null)}
              className="ml-1 rounded-lg p-1 text-zinc-400 transition hover:bg-white/10 hover:text-white shrink-0"
              aria-label="Dismiss notification"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* Pull-to-refresh elegant indicator */}
      <div 
        style={{ height: `${pullDistance}px` }}
        className={`flex items-center justify-center overflow-hidden w-full bg-transparent ${
          isDragging ? '' : 'transition-all duration-300 ease-out'
        }`}
      >
        <div className="flex flex-col items-center justify-center gap-1 py-1.5 text-[#8e8e93]">
          <RefreshCw 
            className={`w-5 h-5 text-zinc-400 ${
              isRefreshing ? 'animate-spin' : ''
            }`} 
          />
          <span className="text-[10px] font-bold tracking-wide uppercase">
            {isRefreshing 
              ? 'Refreshing...' 
              : pullDistance > PULL_THRESHOLD 
                ? 'Release to refresh' 
                : 'Pull to refresh'}
          </span>
        </div>
      </div>

      <div className="mx-auto max-w-4xl space-y-2 sm:space-y-3 md:space-y-4">
        {error && (
          <div className="flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs font-semibold text-amber-200">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1">{error}</div>
          </div>
        )}

        {loading ? (
          <div className="rounded-xl border border-white/10 bg-[#0a0a0a] p-8 text-center text-sm text-zinc-400">
            Syncing posts and calendar...
          </div>
        ) : (
          <div className="space-y-3 md:space-y-4">
            <section className="space-y-5 md:space-y-6">
              <div className="hidden md:block px-1">
                <h2 className="m-0 text-2xl font-bold tracking-tight text-white">Home</h2>
                <p className="m-0 mt-1 text-xs text-zinc-400">Scheduled posts & content queue across your channels</p>
              </div>
              {campaignConnectionIssues.length > 0 && (
                <section className="overflow-hidden rounded-xl border border-white/10 bg-[#0a0a0a] shadow-sm">
                  <div className="border-b border-white/10 px-4 py-4 sm:px-6">
                    <h3 className="m-0 text-sm font-semibold text-white">Channels To Reconnect</h3>
                  </div>
                  <div className="grid gap-2 p-3 md:gap-3 md:p-4 lg:grid-cols-2">
                    {campaignConnectionIssues.map(({ camp, channel, notice }) => (
                      <div
                        key={`${camp._id}-${channel._id}`}
                        className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 md:p-3"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="flex shrink-0 items-center gap-1.5">
                            <PlatformIcon platform={channel.platform} className="h-7 w-7 md:h-8 md:w-8" />
                            <AccountAvatar
                              account={channel}
                              className="h-7 w-7 rounded-full border border-amber-500/30 object-cover shadow-sm md:h-8 md:w-8"
                            />
                          </div>
                          <div className="min-w-0">
                            <p className="m-0 truncate text-sm font-semibold text-white">
                              {getAccountLabel(channel).startsWith('@')
                                ? getAccountLabel(channel)
                                : `@${getAccountLabel(channel)}`}
                            </p>
                            <p className="m-0 truncate text-xs text-amber-300">{camp.name}</p>
                            <p className="m-0 truncate text-[9px] font-semibold text-rose-400">{notice.label}</p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => navigate('/channels', { state: { campaignId: camp._id } })}
                          className="btn-white-solid shrink-0 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors shadow-sm"
                        >
                          Reconnect
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              )}
              {assignedCampaigns.length > 0 ? (
                <div className="grid gap-x-5 gap-y-5 md:gap-x-7 md:gap-y-6 lg:grid-cols-2">
                  {campaignQueueViews.flatMap(({ camp, accountQueues }) => {
                    if (accountQueues.length === 0) {
                      return (
                        <div key={`${camp._id}-empty`} className="rounded-lg border border-white/10 bg-[#0a0a0a] px-4 py-3 shadow-lg">
                          <div className="py-2 text-center">
                            <p className="m-0 text-[10px] font-bold uppercase text-zinc-400">Videos</p>
                            <p className="m-0 mt-0.5 text-xs font-semibold text-white">No videos yet</p>
                          </div>
                        </div>
                      );
                    }

                    return accountQueues.map((queue) => {
                      const queuePost = queue.nextPost;
                      const postsLeft = queue.actionableQueue?.length || 0;
                      const tracking = todayTracking[queue.accountId] || { count: 0, posts: [] };
                      const manualPostedToday = shouldShowManualPostedTimes(queue.account)
                        ? getManualPostedToday(queue.posts)
                        : [];
                      const postedToday = [
                        ...(tracking.posts || []),
                        ...manualPostedToday,
                      ].sort((a, b) => new Date(getPostDisplayPublishedAt(b) || 0) - new Date(getPostDisplayPublishedAt(a) || 0));

                      const postingCooldown = getPostingCooldown(queuePost);
                      const awaitingPostedDecision = isAwaitingPostedDecision(queuePost);
                      const canConfirmAndContinue = Boolean(queuePost);
                      const canBypassCooldown = queuePost && postingCooldown.isLocked;

                      const queueMediaUrl = queuePost ? (getPrimaryMedia(queuePost)?.url || '') : '';
                      const cardPreload = queueMediaUrl ? preloadMap[queueMediaUrl] : null;
                      const isCardDownloading = Boolean(queueMediaUrl)
                        && !awaitingPostedDecision
                        && cardPreload?.status === 'loading';
                      const isCardSharing = Boolean(queuePost) && sharingPostId === queuePost._id;
                      const isCardReady = Boolean(queueMediaUrl)
                        && !awaitingPostedDecision
                        && !isCardSharing
                        && cardPreload?.status === 'ready';
                      const cardGlowClass = (isCardDownloading || isCardSharing)
                        ? 'border-[#7831d6]/70 ring-1 ring-[#7831d6]/50 shadow-[0_0_28px_rgba(120,49,214,0.32)]'
                        : isCardReady
                          ? 'border-emerald-500/40 ring-1 ring-emerald-500/25 shadow-[0_0_20px_rgba(16,185,129,0.18)]'
                          : 'border-white/10 shadow-xl';

                      return (
                        <div
                          key={`${camp._id}-${queue.accountId}`}
                          className={`rounded-xl sm:rounded-2xl border bg-[#0a0a0a] p-4 sm:p-5 transition-all duration-300 ${cardGlowClass}`}
                        >
                          <div className="mb-3 sm:mb-3.5 flex items-center justify-between gap-3">
                            <div className="flex min-w-0 items-center gap-3">
                              <div className="flex items-center gap-2.5 shrink-0">
                                <PlatformIcon platform={queue.account?.platform} className="h-9 w-9 sm:h-10 sm:w-10" />
                                <AccountAvatar
                                  account={queue.account}
                                  className="h-9 w-9 sm:h-10 sm:w-10 rounded-full border border-white/15 object-cover shadow-sm"
                                />
                              </div>
                              <div className="min-w-0">
                                <p className="m-0 truncate text-sm sm:text-base font-bold text-white leading-snug">
                                  {getAccountLabel(queue.account).startsWith('@')
                                    ? getAccountLabel(queue.account)
                                    : `@${getAccountLabel(queue.account)}`}
                                </p>
                                <p className="m-0 truncate text-xs sm:text-sm text-zinc-400">
                                  {queue.account?.displayName || queue.account?.name || 'Assigned Channel'}
                                </p>
                              </div>
                            </div>

                            <div className="flex items-center gap-2">
                              <span className="inline-flex items-center rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-xs font-semibold text-zinc-300">
                                {postsLeft} left
                              </span>
                              {Boolean(queuePost) && (
                                <div className="relative">
                                  <button
                                    type="button"
                                    onClick={() => setOpenQueueMenuId((current) => current === queue.accountId ? null : queue.accountId)}
                                    className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-zinc-400 transition hover:bg-white/10 hover:text-white"
                                    aria-label="Queue actions"
                                  >
                                    <MoreVertical className="h-4.5 w-4.5" />
                                  </button>
                                  {openQueueMenuId === queue.accountId && (
                                    <>
                                      <button
                                        type="button"
                                        className="fixed inset-0 z-20 cursor-default"
                                        aria-label="Close queue actions"
                                        onClick={() => setOpenQueueMenuId(null)}
                                      />
                                      <div className="absolute right-0 top-10 z-30 w-56 overflow-hidden rounded-xl border border-white/10 bg-[#0a0a0a] p-1.5 shadow-2xl">
                                        {canConfirmAndContinue && (
                                          <button
                                            type="button"
                                            onClick={() => handleConfirmPostedOverride(queuePost)}
                                            disabled={markingPostId === queuePost._id}
                                            className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-white/10 disabled:opacity-60"
                                          >
                                            <SkipForward className="mt-0.5 h-4 w-4 shrink-0 text-zinc-300" />
                                            <span className="text-xs font-bold text-white">Confirm posted & move next</span>
                                          </button>
                                        )}
                                        {canBypassCooldown && (
                                          <button
                                            type="button"
                                            onClick={() => handleCooldownBypass(queuePost)}
                                            disabled={bypassingPostId === queuePost._id}
                                            className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-white/10 disabled:opacity-60"
                                          >
                                            <TimerOff className="mt-0.5 h-4 w-4 shrink-0 text-zinc-300" />
                                            <span className="text-xs font-bold text-white">Allow next post now</span>
                                          </button>
                                        )}
                                      </div>
                                    </>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>

                          {postedToday.length > 0 && (
                            <div className="mb-3.5 flex flex-wrap gap-2.5">
                              {postedToday.slice(0, 6).map((post) => (
                                <span
                                  key={post.id}
                                  className="animate-in fade-in zoom-in-95 inline-flex items-center gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/15 px-3.5 py-1.5 text-sm sm:text-[15px] font-bold text-emerald-300 shadow-sm transition-all duration-300 ease-out"
                                >
                                  <input
                                    type="checkbox"
                                    checked
                                    readOnly
                                    aria-label={`Posted at ${formatPostTime(getPostDisplayPublishedAt(post))}`}
                                    className="h-4 w-4 accent-emerald-500"
                                  />
                                  {formatPostTime(getPostDisplayPublishedAt(post))}
                                </span>
                              ))}
                              {postedToday.length > 6 && (
                                <span className="rounded-xl bg-white/10 px-3 py-1.5 text-sm font-bold text-zinc-300 flex items-center">
                                  +{postedToday.length - 6}
                                </span>
                              )}
                            </div>
                          )}

                          {queuePost ? (
                            queuePost.scheduleMode === 'auto' ? (
                              <div className="space-y-2">
                                <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 px-3.5 py-2.5 flex items-center justify-between">
                                  <div className="flex items-center gap-2.5 min-w-0">
                                    <Zap className="h-4.5 w-4.5 text-amber-400 shrink-0" />
                                    <div className="min-w-0">
                                      <p className="m-0 text-xs sm:text-sm font-semibold text-white">Auto Post Scheduled</p>
                                      <p className="m-0 text-sm font-bold text-amber-200 truncate">
                                        {formatPostTime(queuePost.scheduledAt)}
                                      </p>
                                    </div>
                                  </div>
                                  <span className="shrink-0 text-[10px] font-bold uppercase text-amber-300 bg-amber-500/15 border border-amber-500/30 px-2.5 py-0.5 rounded-full">
                                    Auto
                                  </span>
                                </div>
                              </div>
                            ) : awaitingPostedDecision ? (
                              <div className="space-y-2">
                                <div className="grid w-full grid-cols-2 gap-2.5">
                                  <button
                                    type="button"
                                    onClick={() => handleNotPosted(queuePost)}
                                    className="inline-flex min-h-[42px] sm:min-h-[44px] items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/15 px-3.5 py-2 text-xs sm:text-sm font-semibold text-rose-300 transition-colors hover:bg-rose-500/25"
                                  >
                                    Not Posted
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleMarkManualPosted(queuePost)}
                                    disabled={markingPostId === queuePost._id}
                                    className="btn-white-solid inline-flex min-h-[42px] sm:min-h-[44px] items-center justify-center gap-2 rounded-xl px-3.5 py-2 text-xs sm:text-sm font-bold transition-all disabled:opacity-60 shadow-sm"
                                  >
                                    <CheckCircle className="h-4 w-4" />
                                    {markingPostId === queuePost._id ? 'Checking...' : 'Mark as Posted'}
                                  </button>
                                </div>
                                {queuePost.caption?.trim() && (
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      const copied = await handleCopyCaption(queuePost);
                                      if (copied) {
                                        setPostedToast({ type: 'marked', message: 'Caption copied!' });
                                      }
                                    }}
                                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-semibold text-zinc-300 transition hover:bg-white/10 hover:text-white"
                                  >
                                    <Copy className="h-3.5 w-3.5" />
                                    Copy Caption
                                  </button>
                                )}
                              </div>
                            ) : (
                              <div className="space-y-2">
                                {(() => {
                                  const queueMediaUrl = getPrimaryMedia(queuePost)?.url || '';
                                  const btnPreload = queueMediaUrl ? preloadMap[queueMediaUrl] : null;
                                  const isPreloadingThis = btnPreload?.status === 'loading';
                                  const preloadPercent = btnPreload?.percent || 0;
                                  const isReadyThis = Boolean(queueMediaUrl) && btnPreload?.status === 'ready';
                                  return (
                                    <button
                                      type="button"
                                      onClick={() => handleSharePost(queuePost, postingCooldown)}
                                      disabled={sharingPostId === queuePost._id || postingCooldown.isLocked}
                                      className={`relative overflow-hidden inline-flex min-h-[44px] sm:min-h-[48px] w-full items-center justify-center gap-2.5 rounded-xl text-xs sm:text-sm font-bold shadow-md transition-all ${
                                        postingCooldown.isLocked
                                          ? 'border border-white/15 bg-white/5 text-zinc-400 cursor-not-allowed'
                                          : isPreloadingThis
                                            ? 'bg-[#7831d6]/55 text-white border border-[#7831d6]/60'
                                            : 'bg-[#7831d6] hover:bg-[#6825bc] text-white shadow-[#7831d6]/25 active:scale-[0.99]'
                                      } ${sharingPostId === queuePost._id ? 'opacity-70 cursor-wait' : ''}`}
                                    >
                                      {isPreloadingThis && (
                                        <span
                                          className="pointer-events-none absolute inset-y-0 left-0 bg-[#7831d6] transition-all duration-150"
                                          style={{ width: `${preloadPercent}%` }}
                                        />
                                      )}
                                      <Share2 className="relative z-10 h-4.5 w-4.5 shrink-0" />
                                      <span className="relative z-10">
                                        {sharingPostId === queuePost._id
                                          ? 'Opening...'
                                          : postingCooldown.isLocked
                                            ? postingCooldown.label
                                            : isPreloadingThis
                                              ? `Downloading video… ${preloadPercent}%`
                                              : isReadyThis
                                                ? 'Share Video (Ready)'
                                                : 'Share Video'}
                                      </span>
                                    </button>
                                  );
                                })()}
                              </div>
                            )
                          ) : (
                            <div className="py-3 text-center">
                              <p className="m-0 text-xs font-bold uppercase text-zinc-400">Videos</p>
                              <p className="m-0 mt-1 text-sm font-semibold text-white">No videos yet</p>
                            </div>
                          )}
                        </div>
                      );
                    });
                  })}
                </div>
              ) : (
                <div className="p-8 text-center text-sm text-zinc-400 md:p-10 rounded-2xl border border-white/10 bg-[#0a0a0a]">
                  <Calendar className="mx-auto h-8 w-8 text-zinc-600" />
                  <p className="m-0 mt-3 text-base font-semibold text-white">No scheduled posts yet</p>
                  <p className="m-0 mt-1 text-xs text-zinc-400">Connect your social accounts or schedule your first post to see it here.</p>
                  <div className="mt-5 flex items-center justify-center gap-3">
                    <button
                      type="button"
                      onClick={() => navigate('/channels')}
                      className="btn-white-solid rounded-xl px-4 py-2 text-xs font-bold transition shadow-sm"
                    >
                      Connect Channels
                    </button>
                    <button
                      type="button"
                      onClick={() => navigate('/schedule')}
                      className="rounded-xl border border-white/20 bg-white/5 px-4 py-2 text-xs font-semibold text-white transition hover:bg-white/10"
                    >
                      Schedule Post
                    </button>
                  </div>
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
};

export default CreatorCampaigns;
