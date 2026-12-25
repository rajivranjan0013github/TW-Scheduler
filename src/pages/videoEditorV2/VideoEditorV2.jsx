import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { getActiveCampaignId, withCampaignScope } from '../../utils/campaignScope';
import {
  MEDIA_LIBRARY_STALE_TIME,
  MEDIA_LIBRARY_GC_TIME,
  mediaLibraryKeys,
} from './media/mediaLibraryCache';
import { getMediaUrl } from '../../utils/mediaUrls';
import {
  API_BASE_URL,
  PREVIEW_FRAME_WIDTH,
} from '../videoEditor/videoEditorConstants';
import { CaptionDrawer } from '../bulkBuilder/CaptionDrawer';
import {
  DEFAULT_TEXT_SETTINGS,
  normalizeBulkRowsFromStorage,
  sanitizeBulkRowForStorage,
} from '../bulkBuilder/useBulkRows';
import {
  readBulkRowsSnapshot,
  subscribeToBulkRows,
  writeBulkRowsSnapshot,
} from '../bulkBuilder/bulkProjectStore';
import {
  clearAgentReservationMetadata,
  collectAgentReservations,
  queueAgentReservationReleases,
} from '../bulkBuilder/bulkAgentReservations';
import { EditorToolbar } from './components/EditorToolbar';
import { ExportDialog } from './components/ExportDialog';
import { InspectorPanel } from './components/InspectorPanel';
import { MediaPanel } from './components/MediaPanel';
import { PreviewStage } from './components/PreviewStage';
import { ProjectSettingsDialog } from './components/ProjectSettingsDialog';
import { usePlaybackClock } from './hooks/usePlaybackClock';
import {
  updateStoredBulkRowById,
  useBulkExportQueue,
} from './hooks/useBulkExportQueue';
import {
  createGeneratedAudioAsset,
  createLibraryAsset,
  revokeAssetUrl,
} from './media/mediaRegistry';
import {
  bulkRowToProject,
  calculateProjectDuration,
  canRedo,
  canUndo,
  createAudioClip,
  createEditorProject,
  createImageClip,
  createInitialEditorState,
  createTextClip,
  createVideoClip,
  deserializeProject,
  editorActions,
  editorReducer,
  findClipById,
  getPrimaryTrackByType,
  hydrateBulkProjectDurations,
  projectToBulkRow,
  serializeProject,
  trackAcceptsClipType,
} from './project';
import { Timeline } from './timeline';

const DRAFT_STORAGE_KEY = 'tw_video_editor_v2_draft';
const TIMELINE_MIN_HEIGHT = 220;
const TIMELINE_MAX_HEIGHT = 480;
// Toolbar, ruler, compact element/audio lanes, and the taller main-media lane.
const TIMELINE_DEFAULT_HEIGHT = 292;
const WORKSPACE_MIN_HEIGHT = 260;
const EDITOR_TOOLBAR_HEIGHT = 58;

const createEmptyExportState = (overrides = {}) => ({
  open: false,
  mode: 'single', // 'single' | 'bulk'
  rowIds: [],
  exporting: false,
  format: 'video',
  progress: 0,
  message: '',
  error: '',
  phase: 'config', // 'config' | 'rendering' | 'ready-to-save' | 'saving' | 'complete'
  resultUrl: '',
  resultFileName: '',
  resultMimeType: '',
  folderId: 'root',
  folders: [],
  foldersLoading: false,
  folderError: '',
  generatingCaptions: false,
  generatedCaption: '',
  ...overrides,
});

const clampTimelineHeight = (value, maximum = TIMELINE_MAX_HEIGHT) => Math.min(
  Math.max(TIMELINE_MIN_HEIGHT, maximum),
  Math.max(TIMELINE_MIN_HEIGHT, Number(value) || TIMELINE_MIN_HEIGHT),
);

const getInitialTimelineHeight = () => {
  if (typeof window === 'undefined') return TIMELINE_DEFAULT_HEIGHT;
  const availableHeight = Math.max(
    TIMELINE_MIN_HEIGHT,
    Math.min(
      TIMELINE_MAX_HEIGHT,
      window.innerHeight - EDITOR_TOOLBAR_HEIGHT - WORKSPACE_MIN_HEIGHT,
    ),
  );
  return clampTimelineHeight(TIMELINE_DEFAULT_HEIGHT, availableHeight);
};

const getInitialTimelineMaximum = () => {
  if (typeof window === 'undefined') return TIMELINE_MAX_HEIGHT;
  return Math.max(
    TIMELINE_MIN_HEIGHT,
    Math.min(
      TIMELINE_MAX_HEIGHT,
      window.innerHeight - EDITOR_TOOLBAR_HEIGHT - WORKSPACE_MIN_HEIGHT,
    ),
  );
};

const getBulkRows = () => {
  return normalizeBulkRowsFromStorage(readBulkRowsSnapshot());
};

const persistProjectToBulkRow = (project, bulkRowId, { clearResult = true } = {}) => {
  const rows = getBulkRows();
  const rowIndex = rows.findIndex((row) => String(row.id) === String(bulkRowId));
  if (rowIndex < 0) throw new Error('The Bulk Planning Board row no longer exists.');

  const isDualVideo = localStorage.getItem('tw_bulk_builder_dual_video') !== 'false';
  const currentRow = rows[rowIndex];
  const nextRow = sanitizeBulkRowForStorage(projectToBulkRow(project, currentRow, {
    isDualVideo,
    clearResult,
  }));
  const changedReservedSlots = ['video1', 'video2', 'audio'].filter((slot) => {
    const beforeId = String(currentRow?.[slot]?.mediaId || currentRow?.[slot]?.id || '');
    const afterId = String(nextRow?.[slot]?.mediaId || nextRow?.[slot]?.id || '');
    return beforeId !== afterId;
  });
  const releasedReservations = collectAgentReservations(currentRow, changedReservedSlots);
  rows[rowIndex] = clearAgentReservationMetadata(nextRow, changedReservedSlots);
  writeBulkRowsSnapshot(rows, { source: 'editor-v2', rowId: bulkRowId });
  if (releasedReservations.length > 0) {
    queueAgentReservationReleases(releasedReservations, getActiveCampaignId());
  }
  return serializeProject(project);
};

const loadInitialContext = ({ bulkRowId, isBulkProject }) => {
  if (isBulkProject && bulkRowId) {
    const rows = getBulkRows();
    const row = rows.find((candidate) => String(candidate.id) === String(bulkRowId));
    if (row) {
      return {
        project: bulkRowToProject(row, { defaultClipDuration: 5 }),
        bulkRow: row,
        contextKey: `bulk:${bulkRowId}`,
        projectPersisted: Boolean(row.editorProject),
        warning: row.editorProjectStale
          ? 'This row was edited on the Bulk Planning Board after its timeline was saved. The advanced timeline is preserved, but save it again before using advanced export.'
          : '',
      };
    }
    return {
      project: createEditorProject({ name: 'Missing bulk project' }),
      bulkRow: null,
      contextKey: `bulk-missing:${bulkRowId}`,
      projectPersisted: false,
      warning: 'This Bulk Planning Board row no longer exists. Choose another project from Bulk Queue or return to the board.',
    };
  }

  try {
    const savedDraft = localStorage.getItem(DRAFT_STORAGE_KEY);
    if (savedDraft) {
      const parsed = deserializeProject(savedDraft);
      if (parsed && Array.isArray(parsed.tracks)) {
        return {
          project: parsed,
          bulkRow: null,
          contextKey: 'draft',
          projectPersisted: true,
          warning: '',
        };
      }
    }
  } catch (error) {
    console.warn('Could not restore saved video draft:', error);
  }

  return {
    project: createEditorProject(),
    bulkRow: null,
    contextKey: 'draft',
    projectPersisted: true,
    warning: '',
  };
};

const getUploadedMediaSummary = (media) => ({
  resultMediaId: media?._id || media?.id || media?.mediaId || '',
  resultMediaUrl: media?.url || '',
  resultMediaName: media?.name || media?.filename || '',
});

const getProjectSourceUsage = (editorProject) => {
  const clips = (editorProject?.tracks || [])
    .flatMap((track) => track.clips || [])
    .filter((clip) => clip?.enabled !== false)
    .sort((left, right) => Number(left.timelineStart || 0) - Number(right.timelineStart || 0));
  const videoClips = clips.filter((clip) => clip.type === 'video');
  const audioClips = clips.filter((clip) => clip.type === 'audio');
  const textClips = clips.filter((clip) => clip.type === 'text');
  const firstVideo = videoClips.find((clip) => clip.metadata?.bulkSlot === 'video1')
    || videoClips[0];
  const secondVideo = videoClips.find((clip) => (
    clip.metadata?.bulkSlot === 'video2' && clip.id !== firstVideo?.id
  )) || videoClips.find((clip) => clip.id !== firstVideo?.id);
  const music = audioClips.find((clip) => clip.metadata?.bulkAudio === true)
    || audioClips[0];
  const text = textClips.find((clip) => clip.metadata?.bulkCaption === true)
    || textClips[0];

  return {
    firstVideoId: String(firstVideo?.mediaId || ''),
    secondVideoId: String(secondVideo?.mediaId || ''),
    musicId: String(music?.mediaId || ''),
    text: String(text?.text || '').trim(),
  };
};

const hasBulkQueueVideo = (row) => Boolean(
  row?.video1
  || row?.video1Url
  || row?.video
  || row?.videoUrl
  || row?.resultMediaId
  || row?.resultMediaUrl
  || row?.resultVideoUrl
  || (row?.editorProject && calculateProjectDuration(row.editorProject) > 0)
);

const projectAssets = (project) => {
  const assets = new Map();
  project.tracks.forEach((track) => {
    track.clips.forEach((clip) => {
      if (!['video', 'audio', 'image'].includes(clip.type) || !clip.sourceUrl) return;
      const id = clip.mediaId || clip.id;
      if (assets.has(id)) return;
      assets.set(id, {
        id,
        mediaId: clip.mediaId || '',
        sourceType: clip.sourceType || 'library',
        type: clip.type,
        name: clip.name || `${clip.type} asset`,
        url: clip.sourceUrl,
        originalUrl: clip.originalUrl || '',
        duration: clip.sourceDuration || clip.duration || 0,
        mimeType: clip.mimeType || '',
      });
    });
  });
  return [...assets.values()];
};

const getNextTrackStart = (track, preferredTime) => {
  if (!track) return 0;
  const latestEnd = track.clips.reduce(
    (maximum, clip) => Math.max(maximum, Number(clip.timelineStart || 0) + Number(clip.duration || 0)),
    0,
  );
  const preferred = Number(preferredTime || 0);
  return track.type === 'video' ? latestEnd : preferred;
};

const trackHasOverlap = (track, timelineStart, duration) => (
  Boolean(track) && (track.clips || []).some((clip) => {
    const clipStart = Number(clip.timelineStart || 0);
    const clipEnd = clipStart + Number(clip.duration || 0);
    return timelineStart < clipEnd && clipStart < timelineStart + duration;
  })
);

const hasExtractedAudioClip = (project, sourceClipId) => project.tracks.some((track) => (
  track.clips.some((clip) => clip.metadata?.extractedFromClipId === sourceClipId)
));

const getClipTrack = (project, clipId) => project.tracks.find((track) => (
  track.clips.some((clip) => clip.id === clipId)
));

export const VideoEditorV2 = () => {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { token } = useAuth();
  const requestedBulkRowId = searchParams.get('rowId') || '';
  const requestedBulkMode = searchParams.get('mode') === 'bulk';
  const fallbackBulkRowId = useMemo(() => (
    requestedBulkMode && !requestedBulkRowId
      ? String(getBulkRows()[0]?.id || '')
      : ''
  ), [requestedBulkMode, requestedBulkRowId]);
  const bulkRowId = requestedBulkRowId || fallbackBulkRowId;
  const isBulkProject = requestedBulkMode && Boolean(bulkRowId);
  useEffect(() => {
    if (!requestedBulkMode || requestedBulkRowId) return;
    if (!fallbackBulkRowId) {
      navigate('/media/bulk-builder', { replace: true });
      return;
    }
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('mode', 'bulk');
    nextParams.set('rowId', fallbackBulkRowId);
    nextParams.set('panel', 'bulk');
    navigate(`/media/editor?${nextParams.toString()}`, { replace: true });
  }, [fallbackBulkRowId, navigate, requestedBulkMode, requestedBulkRowId, searchParams]);
  const initialContext = useMemo(
    () => loadInitialContext({ bulkRowId, isBulkProject }),
    [bulkRowId, isBulkProject],
  );
  const [state, dispatch] = useReducer(
    editorReducer,
    initialContext.project,
    createInitialEditorState,
  );
  const [assets, setAssets] = useState(() => projectAssets(initialContext.project));
  const [promoAssets, setPromoAssets] = useState([]);
  const [promoFolderName, setPromoFolderName] = useState('');
  const [promoLoading, setPromoLoading] = useState(true);
  const [promoError, setPromoError] = useState('');
  const [libraryOpen, setLibraryOpen] = useState(() => !isBulkProject);
  const [libraryMode, setLibraryMode] = useState('video');
  const [mediaPanelTab, setMediaPanelTab] = useState(() => (
    isBulkProject && searchParams.get('panel') === 'bulk' ? 'bulk' : 'media'
  ));
  const [projectSettingsOpen, setProjectSettingsOpen] = useState(false);
  const [textAiDrawerClipId, setTextAiDrawerClipId] = useState(null);
  const [textAiSuggestions, setTextAiSuggestions] = useState([]);
  const [textAiVibe, setTextAiVibe] = useState('');
  const [rippleDeleteEnabled, setRippleDeleteEnabled] = useState(true);
  const [magneticSnappingEnabled, setMagneticSnappingEnabled] = useState(true);
  const [extractingAudioClipId, setExtractingAudioClipId] = useState(null);
  const [status, setStatus] = useState(() => (
    initialContext.warning
      ? { type: 'warning', text: initialContext.warning }
      : null
  ));
  const [exportState, setExportState] = useState(createEmptyExportState);
  const [showExitDialog, setShowExitDialog] = useState(false);
  const [savingResult, setSavingResult] = useState(false);
  const [selectedBulkRowIds, setSelectedBulkRowIds] = useState([]);
  const [timelineHeight, setTimelineHeight] = useState(getInitialTimelineHeight);
  const [timelineExpandedToLeft, setTimelineExpandedToLeft] = useState(false);
  const [timelineMaximum, setTimelineMaximum] = useState(getInitialTimelineMaximum);
  const assetsRef = useRef(assets);
  const editorLayoutRef = useRef(null);
  const timelineResizeRef = useRef(null);
  const mediaRegistryRef = useRef(new Map());
  const ffmpegRef = useRef(null);
  const exportAbortRef = useRef(null);
  const bulkExportAutoStartRef = useRef(false);
  const audioExtractionAbortRef = useRef(null);
  const resultUrlRef = useRef('');
  const autosaveTimerRef = useRef(null);
  const contextKeyRef = useRef(initialContext.contextKey);
  const bulkSyncedProjectRef = useRef(serializeProject(initialContext.project));
  const savedProjectRef = useRef(
    initialContext.projectPersisted ? serializeProject(initialContext.project) : '',
  );

  const uploadBulkQueueResult = useCallback(async ({
    row,
    project: renderedProject,
    blob,
    fileName,
    mimeType,
    signal,
    uploadOptions,
    onProgress,
  }) => {
    if (signal.aborted) throw signal.reason || new Error('Bulk export cancelled.');
    let generatedCaption = row.generatedCaption || '';
    if (uploadOptions?.generateCaptions) {
      onProgress?.(0.05, 'Generating AI caption…');
      const captionResponse = await fetch(`${API_BASE_URL}/api/ai/generate-caption${withCampaignScope()}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          videoName: row.caption || row.video1?.name || row.id || 'short video',
        }),
        signal,
      });
      if (!captionResponse.ok) {
        const payload = await captionResponse.json().catch(() => ({}));
        throw new Error(payload.message || 'The AI caption could not be generated.');
      }
      const captionPayload = await captionResponse.json();
      generatedCaption = captionPayload.caption || '';
      onProgress?.(0.35, 'Caption generated. Saving video…');
    }
    const resolvedName = fileName || `${row.caption || row.id || 'bulk-video'}.mp4`;
    const formData = new FormData();
    formData.append('file', new File([blob], resolvedName, { type: mimeType || 'video/mp4' }));
    const folderId = uploadOptions?.folderId || 'root';
    formData.append('folderId', folderId === 'root' ? 'null' : folderId);
    formData.append('tags', 'editor,timeline,bulk');
    formData.append('campaignId', getActiveCampaignId());
    formData.append('sourceUsage', JSON.stringify(getProjectSourceUsage(renderedProject)));
    if (generatedCaption) formData.append('caption', generatedCaption);
    onProgress?.(0.5, 'Uploading to Media Library…');
    const response = await fetch(`${API_BASE_URL}/api/media/upload`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: formData,
      signal,
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.message || 'The rendered video could not be uploaded to Media Library.');
    }
    const payload = await response.json();
    onProgress?.(1, 'Saved to Media Library.');
    return {
      media: payload?.media || payload,
      generatedCaption,
    };
  }, [token]);

  const bulkExportQueue = useBulkExportQueue({
    ffmpegRef,
    uploadResult: uploadBulkQueueResult,
  });
  const bulkQueueState = useMemo(() => ({
    running: bulkExportQueue.isRunning,
    progress: Math.round(Number(bulkExportQueue.overallProgress) * 100),
    message: bulkExportQueue.currentItem?.message
      || (bulkExportQueue.isRunning ? 'Preparing bulk queue…' : ''),
    completed: bulkExportQueue.queue.completed,
    total: bulkExportQueue.queue.total,
    status: bulkExportQueue.queue.status,
  }), [
    bulkExportQueue.currentItem,
    bulkExportQueue.isRunning,
    bulkExportQueue.overallProgress,
    bulkExportQueue.queue.completed,
    bulkExportQueue.queue.status,
    bulkExportQueue.queue.total,
  ]);
  const bulkQueueRows = useMemo(() => bulkExportQueue.rows
    .filter(hasBulkQueueVideo)
    .map((row) => {
      const item = bulkExportQueue.queue.items[String(row.id)];
      const itemMatchesStoredResult = item && (
        (row.status === 'done' && item.status === 'done')
        || (row.status === 'error' && item.status === 'error')
        || item.status === 'rendered'
      );
      return item && (bulkExportQueue.isRunning || itemMatchesStoredResult) ? {
        ...row,
        queueStatus: item.status,
        bulkExportError: item.error || '',
        queueMessage: item.message || '',
        renderedVideoUrl: item.renderedVideoUrl || '',
        renderedFileName: item.renderedFileName || '',
        generatedCaption: item.generatedCaption ?? row.generatedCaption,
        queueResultUrl: getMediaUrl(row.resultMediaUrl || row.resultVideoUrl),
      } : {
        ...row,
        queueResultUrl: getMediaUrl(row.resultMediaUrl || row.resultVideoUrl),
      };
    }), [bulkExportQueue.isRunning, bulkExportQueue.queue.items, bulkExportQueue.rows]);
  const { project, currentTime, isPlaying, selectedClipId } = state;
  const projectRef = useRef(project);
  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;
  const selectedClip = findClipById(project, selectedClipId);
  const textAiTargetClip = textAiDrawerClipId
    ? findClipById(project, textAiDrawerClipId)
    : null;
  const selectedClipTrack = selectedClipId ? getClipTrack(project, selectedClipId) : null;
  const extractAudioDisabled = Boolean(extractingAudioClipId)
    || bulkQueueState.running
    || selectedClip?.type !== 'video'
    || selectedClipTrack?.locked
    || (!selectedClip?.sourceUrl && !selectedClip?.mediaId)
    || hasExtractedAudioClip(project, selectedClipId);
  const contentDuration = calculateProjectDuration(project);
  const projectDuration = Math.max(0.1, contentDuration);

  const exportDialogItems = useMemo(() => {
    if (exportState.mode === 'bulk') {
      const requestedIds = new Set(exportState.rowIds.map(String));
      return bulkQueueRows
        .filter((row) => requestedIds.has(String(row.id)))
        .map((row, idx) => ({
          id: String(row.id),
          name: row.resultMediaName || row.video1?.name || row.caption || `Video ${idx + 1}`,
          duration: Number(row.video1?.duration || 0),
          previewUrl: row.renderedVideoUrl || row.queueResultUrl || row.video1Url || row.video1?.url || '',
          renderedVideoUrl: row.renderedVideoUrl || '',
          renderedFileName: row.renderedFileName || '',
          queueStatus: row.queueStatus || row.status || 'ready',
          queueMessage: row.queueMessage || '',
          generatedCaption: row.generatedCaption || '',
          error: row.bulkExportError || '',
          row,
        }));
    }
    return [{
      id: bulkRowId ? String(bulkRowId) : 'current-project',
      name: project?.name || 'Current Project',
      duration: calculateProjectDuration(project),
      previewUrl: exportState.resultUrl || (bulkRowId ? bulkQueueRows.find((r) => String(r.id) === String(bulkRowId))?.video1Url : '') || '',
      renderedVideoUrl: exportState.resultUrl || '',
      renderedFileName: exportState.resultFileName || '',
      queueStatus: exportState.resultUrl ? 'rendered' : (exportState.exporting ? 'processing' : 'ready'),
      queueMessage: exportState.message || '',
      generatedCaption: exportState.generatedCaption || '',
      error: exportState.error || '',
    }];
  }, [bulkQueueRows, bulkRowId, exportState, project]);

  useEffect(() => {
    projectRef.current = project;
  }, [project]);

  useEffect(() => {
    if (!isBulkProject) return;
    const storedRows = readBulkRowsSnapshot();
    const canonicalRows = getBulkRows().map(sanitizeBulkRowForStorage);
    if (JSON.stringify(storedRows) !== JSON.stringify(canonicalRows)) {
      writeBulkRowsSnapshot(canonicalRows, { source: 'editor-v2-bulk-migration' });
    }
  }, [isBulkProject]);

  useEffect(() => {
    if (!isBulkProject || !bulkRowId) return undefined;
    return subscribeToBulkRows(({ source, rowId }) => {
      if (source === 'editor-v2') return;
      if (rowId && String(rowId) !== String(bulkRowId)) return;

      const latestRow = getBulkRows().find((row) => (
        String(row.id) === String(bulkRowId)
      ));
      if (!latestRow?.editorProject) return;

      const latestProject = bulkRowToProject(latestRow);
      const latestSnapshot = serializeProject(latestProject);
      if (latestSnapshot === bulkSyncedProjectRef.current) return;

      const localSnapshot = serializeProject(projectRef.current);
      if (localSnapshot !== bulkSyncedProjectRef.current) {
        setStatus({
          type: 'error',
          text: 'This bulk row changed elsewhere while local timeline edits were pending. Return to the board and reopen the row to choose the latest version.',
        });
        return;
      }

      exportAbortRef.current?.abort(new Error('The bulk project changed.'));
      exportAbortRef.current = null;
      audioExtractionAbortRef.current?.abort(new Error('The bulk project changed.'));
      audioExtractionAbortRef.current = null;
      const nextAssets = projectAssets(latestProject);
      assetsRef.current.forEach((asset) => {
        if (!nextAssets.some((candidate) => candidate.url === asset.url)) {
          revokeAssetUrl(asset);
        }
      });
      assetsRef.current = nextAssets;
      setAssets(nextAssets);
      dispatch(editorActions.loadProject(latestProject));
      bulkSyncedProjectRef.current = latestSnapshot;
      savedProjectRef.current = latestSnapshot;
      setStatus(null);
    });
  }, [bulkRowId, isBulkProject]);

  useEffect(() => {
    if (
      !isBulkProject
      || !bulkRowId
      || contextKeyRef.current !== initialContext.contextKey
    ) {
      return;
    }
    const snapshot = serializeProject(project);
    if (snapshot === bulkSyncedProjectRef.current) return;

    try {
      persistProjectToBulkRow(project, bulkRowId, { clearResult: true });
      bulkSyncedProjectRef.current = snapshot;
      savedProjectRef.current = snapshot;
    } catch (error) {
      setStatus({
        type: 'error',
        text: error.message || 'Changes could not be synced to the Bulk Planning Board.',
      });
    }
  }, [bulkRowId, initialContext.contextKey, isBulkProject, project]);

  useEffect(() => {
    assetsRef.current = assets;
    const registry = new Map();
    const availableAssets = [...assets, ...promoAssets];
    availableAssets.forEach((asset) => registry.set(asset.id, asset));
    project.tracks.forEach((track) => {
      track.clips.forEach((clip) => {
        const asset = availableAssets.find((candidate) => (
          candidate.id === clip.mediaId || candidate.mediaId === clip.mediaId
        ));
        if (clip.mediaId && asset) registry.set(clip.mediaId, asset);
      });
    });
    mediaRegistryRef.current = registry;
  }, [assets, project.tracks, promoAssets]);

  useEffect(() => () => {
    assetsRef.current.forEach(revokeAssetUrl);
    if (resultUrlRef.current) URL.revokeObjectURL(resultUrlRef.current);
    if (autosaveTimerRef.current) window.clearTimeout(autosaveTimerRef.current);
    ffmpegRef.current?.terminate?.();
    exportAbortRef.current?.abort();
    audioExtractionAbortRef.current?.abort();
  }, []);

  useEffect(() => {
    if (isBulkProject) return undefined;
    if (autosaveTimerRef.current) window.clearTimeout(autosaveTimerRef.current);
    autosaveTimerRef.current = window.setTimeout(() => {
      try {
        localStorage.setItem(DRAFT_STORAGE_KEY, serializeProject(project));
      } catch {
        setStatus({ type: 'error', text: 'This browser could not autosave the project.' });
      }
    }, 500);
    return () => {
      if (autosaveTimerRef.current) window.clearTimeout(autosaveTimerRef.current);
    };
  }, [isBulkProject, project]);

  // Intercept browser back button in standalone mode to show exit confirmation dialog
  useEffect(() => {
    if (isBulkProject) return undefined;

    const handlePopState = () => {
      window.history.pushState(null, '', window.location.href);
      setShowExitDialog(true);
    };

    window.history.pushState(null, '', window.location.href);
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [isBulkProject]);

  // Prevent accidental tab closure or refresh in standalone mode
  useEffect(() => {
    if (isBulkProject) return undefined;
    const handleBeforeUnload = (event) => {
      const currentProject = projectRef.current;
      const snapshot = serializeProject(currentProject);
      if (snapshot !== savedProjectRef.current) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isBulkProject]);

  const setCurrentTime = useCallback((time) => {
    dispatch(editorActions.setCurrentTime(time));
  }, []);
  const setPlaying = useCallback((nextPlaying) => {
    dispatch(editorActions.setPlaying(nextPlaying));
  }, []);
  const { seek } = usePlaybackClock({
    isPlaying,
    currentTime,
    duration: projectDuration,
    onTimeChange: setCurrentTime,
    onPlayingChange: setPlaying,
  });

  useEffect(() => {
    const layout = editorLayoutRef.current;
    if (!layout) return undefined;

    const updateTimelineBounds = () => {
      const maximum = Math.max(
        TIMELINE_MIN_HEIGHT,
        Math.min(TIMELINE_MAX_HEIGHT, layout.clientHeight - WORKSPACE_MIN_HEIGHT),
      );
      setTimelineMaximum(maximum);
      setTimelineHeight((current) => clampTimelineHeight(current, maximum));
    };

    updateTimelineBounds();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(updateTimelineBounds);
      observer.observe(layout);
      return () => {
        observer.disconnect();
        timelineResizeRef.current = null;
      };
    }

    window.addEventListener('resize', updateTimelineBounds);
    return () => {
      window.removeEventListener('resize', updateTimelineBounds);
      timelineResizeRef.current = null;
    };
  }, []);

  const handleTimelineResizeStart = useCallback((event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    timelineResizeRef.current = {
      pointerId: event.pointerId,
      startHeight: timelineHeight,
      startY: event.clientY,
      maximum: timelineMaximum,
    };
  }, [timelineHeight, timelineMaximum]);

  const handleTimelineResizeMove = useCallback((event) => {
    const interaction = timelineResizeRef.current;
    if (!interaction || interaction.pointerId !== event.pointerId) return;
    event.preventDefault();
    const nextHeight = interaction.startHeight + (interaction.startY - event.clientY);
    setTimelineHeight(clampTimelineHeight(nextHeight, interaction.maximum));
  }, []);

  const handleTimelineResizeEnd = useCallback((event) => {
    const interaction = timelineResizeRef.current;
    if (!interaction || interaction.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    timelineResizeRef.current = null;
  }, []);

  const handleTimelineResizeKeyDown = useCallback((event) => {
    const step = event.shiftKey ? 40 : 12;
    let nextHeight = timelineHeight;
    if (event.key === 'ArrowUp') nextHeight += step;
    else if (event.key === 'ArrowDown') nextHeight -= step;
    else if (event.key === 'Home') nextHeight = TIMELINE_MIN_HEIGHT;
    else if (event.key === 'End') nextHeight = timelineMaximum;
    else return;

    event.preventDefault();
    setTimelineHeight(clampTimelineHeight(nextHeight, timelineMaximum));
  }, [timelineHeight, timelineMaximum]);

  useEffect(() => {
    if (contextKeyRef.current === initialContext.contextKey) return;
    contextKeyRef.current = initialContext.contextKey;
    exportAbortRef.current?.abort(new Error('The editor project changed.'));
    exportAbortRef.current = null;
    audioExtractionAbortRef.current?.abort(new Error('The editor project changed.'));
    audioExtractionAbortRef.current = null;
    assetsRef.current.forEach(revokeAssetUrl);
    const nextAssets = projectAssets(initialContext.project);
    assetsRef.current = nextAssets;
    setAssets(nextAssets);
    dispatch(editorActions.loadProject(initialContext.project));
    bulkSyncedProjectRef.current = serializeProject(initialContext.project);
    savedProjectRef.current = initialContext.projectPersisted
      ? serializeProject(initialContext.project)
      : '';
    setLibraryOpen(!isBulkProject);
    setLibraryMode('video');
    setMediaPanelTab(isBulkProject && searchParams.get('panel') === 'bulk' ? 'bulk' : 'media');
    setProjectSettingsOpen(false);
    setExtractingAudioClipId(null);
    setExportState(createEmptyExportState());
    if (resultUrlRef.current) {
      URL.revokeObjectURL(resultUrlRef.current);
      resultUrlRef.current = '';
    }
    setStatus(initialContext.warning
      ? { type: 'warning', text: initialContext.warning }
      : null);
  }, [initialContext, isBulkProject, searchParams]);

  useEffect(() => {
    const controller = new AbortController();

    const loadPromoVideos = async () => {
      setPromoLoading(true);
      setPromoError('');
      setPromoAssets([]);
      setPromoFolderName('');

      const campaignId = getActiveCampaignId();
      if (!campaignId) {
        setPromoLoading(false);
        return;
      }

      try {
        const headers = token ? { Authorization: `Bearer ${token}` } : {};
        const campaignsResponse = await fetch(`${API_BASE_URL}/api/accounts/campaigns`, {
          headers,
          signal: controller.signal,
        });
        const campaignsPayload = await campaignsResponse.json();
        if (!campaignsResponse.ok) {
          throw new Error(campaignsPayload.message || 'Unable to load the campaign promo folder.');
        }
        const campaign = (Array.isArray(campaignsPayload) ? campaignsPayload : [])
          .find((item) => String(item._id) === String(campaignId));
        const promoFolderId = String(campaign?.promoFolderId?._id || campaign?.promoFolderId || '');
        if (!promoFolderId) return;

        const scope = new URLSearchParams({ campaignId });
        const mediaParams = new URLSearchParams({ campaignId, folderId: promoFolderId });
        const [foldersResponse, mediaResponse] = await Promise.all([
          fetch(`${API_BASE_URL}/api/media/folders?${scope.toString()}`, {
            headers,
            signal: controller.signal,
          }),
          fetch(`${API_BASE_URL}/api/media?${mediaParams.toString()}`, {
            headers,
            signal: controller.signal,
          }),
        ]);
        const [foldersPayload, mediaPayload] = await Promise.all([
          foldersResponse.json(),
          mediaResponse.json(),
        ]);
        if (!foldersResponse.ok) {
          throw new Error(foldersPayload.message || 'Unable to read the assigned promo folder.');
        }
        if (!mediaResponse.ok) {
          throw new Error(mediaPayload.message || 'Unable to load promo videos.');
        }

        const folder = (Array.isArray(foldersPayload) ? foldersPayload : [])
          .find((item) => String(item._id) === promoFolderId);
        setPromoFolderName(folder?.name || 'Promo folder');
        setPromoAssets((Array.isArray(mediaPayload) ? mediaPayload : [])
          .filter((item) => item?.type === 'video' && item.url)
          .map((item) => ({
            id: String(item._id || item.id || item.mediaId),
            mediaId: String(item._id || item.id || item.mediaId),
            sourceType: 'library',
            type: 'video',
            name: item.name || item.filename || 'Promo video',
            url: getMediaUrl(item.url, { apiBaseUrl: API_BASE_URL }),
            originalUrl: item.url,
            thumbnailUrl: item.thumbnailUrl || '',
            mimeType: item.mimeType || item.mimetype || '',
            duration: Number(item.duration || 0),
            width: Number(item.width || 0),
            height: Number(item.height || 0),
          })));
      } catch (error) {
        if (error.name !== 'AbortError') {
          setPromoError(error.message || 'Unable to load promo videos.');
        }
      } finally {
        if (!controller.signal.aborted) setPromoLoading(false);
      }
    };

    void loadPromoVideos();
    return () => controller.abort();
  }, [initialContext.contextKey, token]);

  useEffect(() => {
    const bulkRow = initialContext.bulkRow;
    if (!isBulkProject || !bulkRow) return undefined;
    const estimatedClips = initialContext.project.tracks.flatMap((track) => (
      track.type === 'video'
        ? track.clips.filter((clip) => clip.metadata?.durationEstimated && clip.sourceUrl)
        : []
    ));
    if (estimatedClips.length === 0) return undefined;

    let cancelled = false;
    const initialSnapshot = serializeProject(initialContext.project);
    setStatus({ type: 'warning', text: 'Reading source durations before this timeline can be saved…' });

    const hydrateDurations = async () => {
      const results = await Promise.allSettled(estimatedClips.map(async (clip) => {
        const asset = await createLibraryAsset({
          id: clip.mediaId || clip.id,
          mediaId: clip.mediaId || '',
          name: clip.name,
          type: 'video',
          url: clip.sourceUrl,
          originalUrl: clip.originalUrl || '',
          duration: 0,
        });
        return {
          slot: clip.metadata?.bulkSlot,
          duration: Number(asset.duration || 0),
        };
      }));
      if (cancelled) return;

      const videoDurations = {};
      results.forEach((result) => {
        if (result.status === 'fulfilled' && result.value.slot && result.value.duration > 0) {
          videoDurations[result.value.slot] = result.value.duration;
        }
      });
      if (Object.keys(videoDurations).length === 0) {
        setStatus({
          type: 'warning',
          text: 'Source durations could not be read. The timeline is using estimated clip lengths; verify trims before saving.',
        });
        return;
      }
      const currentProject = projectRef.current;
      const initialClips = initialContext.project.tracks.flatMap((t) => t.clips);
      const currentClips = currentProject.tracks.flatMap((t) => t.clips);
      const userEditedTimeline = initialClips.length !== currentClips.length
        || initialClips.some((clip, idx) => (
          clip.id !== currentClips[idx]?.id
          || clip.timelineStart !== currentClips[idx]?.timelineStart
          || (!clip.metadata?.durationEstimated && clip.duration !== currentClips[idx]?.duration)
        ));

      if (userEditedTimeline) {
        setStatus({
          type: 'warning',
          text: 'Source durations finished loading after the timeline was edited, so your edits were kept. Verify the estimated clip lengths before saving.',
        });
        return;
      }

      const hydratedProject = hydrateBulkProjectDurations(
        projectRef.current,
        videoDurations,
      );
      const hydratedSnapshot = serializeProject(hydratedProject);
      if (hydratedSnapshot === initialSnapshot) return;

      try {
        persistProjectToBulkRow(hydratedProject, bulkRowId, { clearResult: false });
      } catch (error) {
        setStatus({
          type: 'error',
          text: error.message || 'Source durations loaded, but could not be synced to the Bulk Planning Board.',
        });
        return;
      }

      bulkSyncedProjectRef.current = hydratedSnapshot;
      dispatch(editorActions.loadProject(hydratedProject));
      const nextAssets = projectAssets(hydratedProject);
      assetsRef.current = nextAssets;
      setAssets(nextAssets);
      savedProjectRef.current = hydratedSnapshot;
      const hasRemainingEstimates = hydratedProject.tracks.some((track) => (
        track.clips.some((clip) => clip.metadata?.durationEstimated === true)
      ));
      setStatus(hasRemainingEstimates
        ? {
          type: 'warning',
          text: 'Some source durations could not be read. Resolved clips were saved; verify the remaining estimated clip lengths before export.',
        }
        : { type: 'success', text: 'Source durations loaded. The timeline is ready.' });
    };

    void hydrateDurations();
    return () => {
      cancelled = true;
    };
  }, [bulkRowId, initialContext, isBulkProject]);

  useEffect(() => {
    const handleKeyboard = (event) => {
      if (projectSettingsOpen) return;
      const target = event.target;
      const isRangeInput = target instanceof HTMLInputElement && target.type === 'range';
      if (event.code === 'Space' && isRangeInput) {
        event.preventDefault();
        target.blur();
        if (!event.repeat) setPlaying(!isPlaying);
        return;
      }
      const isTyping = target instanceof HTMLElement && (
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable
      );
      const withCommand = event.metaKey || event.ctrlKey;
      const isSplitShortcut = event.code === 'KeyS' && !withCommand && !event.altKey;
      if (isTyping && !(isRangeInput && isSplitShortcut)) return;

      if (event.code === 'Space') {
        event.preventDefault();
        if (target instanceof HTMLElement) {
          target.blur();
        }
        if (!event.repeat) setPlaying(!isPlaying);
      } else if (
        (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
        && !event.altKey
        && !withCommand
      ) {
        event.preventDefault();
        const fps = Math.max(1, Number(project.output.fps) || 30);
        const framePosition = currentTimeRef.current * fps;
        const frameIndex = event.key === 'ArrowRight'
          ? Math.floor(framePosition + 0.000001) + 1
          : Math.ceil(framePosition - 0.000001) - 1;
        setPlaying(false);
        seek(frameIndex / fps);
      } else if (withCommand && event.key.toLowerCase() === 'z' && event.shiftKey) {
        event.preventDefault();
        dispatch(editorActions.redo());
      } else if (withCommand && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        dispatch(editorActions.undo());
      } else if (isSplitShortcut && selectedClipId) {
        event.preventDefault();
        if (event.repeat) return;
        if (isRangeInput) target.blur();
        setPlaying(false);
        dispatch(editorActions.splitClip(selectedClipId, currentTimeRef.current));
      } else if ((event.key === 'Delete' || event.key === 'Backspace') && selectedClipId) {
        event.preventDefault();
        dispatch(rippleDeleteEnabled
          ? editorActions.rippleDeleteClip(selectedClipId)
          : editorActions.deleteClip(selectedClipId));
      }
    };
    window.addEventListener('keydown', handleKeyboard);
    return () => window.removeEventListener('keydown', handleKeyboard);
  }, [
    isPlaying,
    project.output.fps,
    projectSettingsOpen,
    rippleDeleteEnabled,
    seek,
    selectedClipId,
    setPlaying,
  ]);

  const addAssetToTimeline = useCallback(async (asset, options = {}) => {
    try {
      const type = asset.type;
      if (!['video', 'image', 'audio'].includes(type)) {
        throw new Error('This item cannot be added to the timeline.');
      }
      const needsDuration = ['audio', 'video'].includes(type)
        && Number(asset.duration || 0) <= 0;
      const resolvedAsset = needsDuration
        ? await createLibraryAsset(asset)
        : asset;
      const sourceDuration = Number(resolvedAsset.duration || 0);
      const currentProjectDuration = calculateProjectDuration(project);
      const fallbackDuration = type === 'image'
        ? 3
        : Math.max(0.1, sourceDuration || (currentProjectDuration > 0 ? currentProjectDuration : 10));
      const duration = fallbackDuration;

      const mainVideoTrack = getPrimaryTrackByType(project, 'video');
      const mainAudioTrack = getPrimaryTrackByType(project, 'audio');
      const requestedTrack = options.trackId
        ? project.tracks.find((track) => track.id === options.trackId)
        : null;
      if (options.trackId && (
        !requestedTrack
        || requestedTrack.locked
        || !trackAcceptsClipType(requestedTrack.type, type)
      )) {
        throw new Error(`This ${type} cannot be dropped on that track.`);
      }
      const placement = options.trackType === 'overlay'
        ? 'overlay'
        : options.trackType === 'video' || options.trackType === 'audio'
          ? 'main'
          : type === 'audio'
            ? 'main'
            : type === 'video' && (mainVideoTrack?.clips.length || 0) === 0
              ? 'main'
              : 'overlay';
      const mainTrack = requestedTrack || (type === 'audio' ? mainAudioTrack : mainVideoTrack);
      if (placement === 'main' && !mainTrack) {
        throw new Error(`The project has no main ${type} track.`);
      }

      const requestedTimelineStart = Number(options.timelineStart);
      const hasRequestedTimelineStart = Number.isFinite(requestedTimelineStart);
      const appendToMainVideo = options.trackType === 'video' && placement === 'main';
      const timelineStart = appendToMainVideo
        ? getNextTrackStart(mainTrack, 0)
        : hasRequestedTimelineStart
          ? Math.max(0, requestedTimelineStart)
          : placement === 'overlay'
            ? Math.max(0, currentTime)
            : getNextTrackStart(mainTrack, currentTime);

      const input = {
        name: resolvedAsset.name,
        mediaId: resolvedAsset.id,
        sourceUrl: resolvedAsset.url,
        originalUrl: resolvedAsset.originalUrl || '',
        sourceType: resolvedAsset.sourceType,
        mimeType: resolvedAsset.mimeType || '',
        sourceDuration: type === 'image' ? 0 : (sourceDuration > 0 ? sourceDuration : duration),
        timelineStart,
        duration,
        ...(type === 'video' && placement === 'overlay'
          ? { transform: { x: 0.5, y: 0.5, scale: 0.5, rotation: 0, opacity: 1 } }
          : {}),
      };
      const clip = type === 'audio'
        ? createAudioClip(input)
        : type === 'image'
          ? createImageClip(input)
          : createVideoClip(input);

      setAssets((current) => (
        current.some((candidate) => candidate.id === resolvedAsset.id)
          ? current.map((candidate) => (
            candidate.id === resolvedAsset.id ? resolvedAsset : candidate
          ))
          : [resolvedAsset, ...current]
      ));
      const useRequestedTrack = requestedTrack && (
        placement !== 'overlay' || !trackHasOverlap(requestedTrack, timelineStart, duration)
      );
      dispatch(editorActions.addClip(clip, {
        placement,
        ...(useRequestedTrack ? { trackId: requestedTrack.id } : {}),
      }));
      seek(timelineStart);
      return true;
    } catch (error) {
      setStatus({ type: 'error', text: error.message || 'The media could not be added to the timeline.' });
      return false;
    }
  }, [currentTime, project, seek]);

  const handleLibrarySelection = useCallback(async (item) => {
    const asset = await createLibraryAsset({ ...item, type: item.type || libraryMode });
    setAssets((current) => (
      current.some((candidate) => candidate.id === asset.id)
        ? current
        : [asset, ...current]
    ));
    const added = await addAssetToTimeline(asset);
    if (added) {
      setStatus({
        type: 'success',
        text: `${asset.name || 'Media'} added to the timeline.`,
      });
    }
  }, [addAssetToTimeline, libraryMode]);

  const addPromoAssetToTimeline = useCallback(async (asset) => {
    try {
      const hydratedAsset = Number(asset.duration || 0) > 0
        ? asset
        : await createLibraryAsset(asset);
      setPromoAssets((current) => current.map((item) => (
        item.id === asset.id ? hydratedAsset : item
      )));
      await addAssetToTimeline(hydratedAsset);
    } catch (error) {
      setStatus({ type: 'error', text: error.message || 'The promo video could not be added.' });
    }
  }, [addAssetToTimeline]);

  const addText = useCallback((text, options = {}) => {
    const requestedTimelineStart = Number(options.timelineStart);
    const timelineStart = Number.isFinite(requestedTimelineStart)
      ? Math.max(0, requestedTimelineStart)
      : Math.max(0, currentTime);
    const duration = 3;
    const bulkTextScale = project.output.width / PREVIEW_FRAME_WIDTH;
    const clip = createTextClip({
      name: text,
      text,
      timelineStart,
      duration,
      style: {
        fontFamily: 'Outfit',
        fontWeight: '600',
        fontSize: DEFAULT_TEXT_SETTINGS.fontSize * bulkTextScale,
        color: '#ffffff',
        strokeColor: '#000000',
        strokeWidth: DEFAULT_TEXT_SETTINGS.strokeWidth * bulkTextScale,
        backgroundColor: 'transparent',
        backgroundType: 'None',
        textAlign: 'center',
        lineHeight: 1.3,
      },
      transform: { x: 0.5, y: 0.25, scale: 1, rotation: 0, opacity: 1 },
    });
    const requestedTrack = options.trackId
      ? project.tracks.find((track) => track.id === options.trackId)
      : null;
    const useRequestedTrack = requestedTrack
      && trackAcceptsClipType(requestedTrack.type, 'text')
      && !requestedTrack.locked
      && !trackHasOverlap(requestedTrack, timelineStart, duration);
    dispatch(editorActions.addClip(clip, {
      placement: 'overlay',
      ...(useRequestedTrack ? { trackId: requestedTrack.id } : {}),
    }));
    seek(timelineStart);
  }, [currentTime, project, seek]);

  const handleTimelineItemDrop = useCallback(async ({
    item,
    trackId,
    trackType,
    timelineStart,
  }) => {
    if (item?.kind === 'text') {
      addText(item.text || 'Text', { trackId, timelineStart });
      setStatus({ type: 'success', text: 'Text added to the timeline.' });
      return;
    }

    if (item?.kind !== 'asset' || !item.asset) return;
    const added = await addAssetToTimeline(item.asset, {
      trackId,
      trackType,
      timelineStart,
    });
    if (added) {
      setStatus({
        type: 'success',
        text: `${item.asset.name || 'Media'} added to the timeline.`,
      });
    }
  }, [addAssetToTimeline, addText]);

  useEffect(() => {
    const handleAddTextShortcut = (event) => {
      if (
        event.code !== 'KeyT'
        || event.repeat
        || event.metaKey
        || event.ctrlKey
        || event.altKey
        || projectSettingsOpen
      ) return;

      const target = event.target;
      const isTyping = target instanceof HTMLElement && (
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable
      );
      if (isTyping) return;

      event.preventDefault();
      addText('Add text');
    };

    window.addEventListener('keydown', handleAddTextShortcut);
    return () => window.removeEventListener('keydown', handleAddTextShortcut);
  }, [addText, projectSettingsOpen]);

  const updateSelectedClip = useCallback((changes) => {
    if (selectedClipId) dispatch(editorActions.updateClip(selectedClipId, changes));
  }, [selectedClipId]);

  const setSelectedClipPlaybackRate = useCallback((playbackRate, options) => {
    if (selectedClipId) {
      dispatch(editorActions.setClipPlaybackRate(selectedClipId, playbackRate, {
        ...options,
        rippleFollowingClips: magneticSnappingEnabled,
      }));
    }
  }, [magneticSnappingEnabled, selectedClipId]);

  const extractSelectedVideoAudio = useCallback(async (clipId) => {
    if (extractingAudioClipId) return;
    const sourceClip = findClipById(projectRef.current, clipId);
    if (!sourceClip || sourceClip.type !== 'video') {
      setStatus({ type: 'error', text: 'Select a video clip before extracting MP3 audio.' });
      return;
    }
    if (!sourceClip.sourceUrl && !sourceClip.mediaId) {
      setStatus({ type: 'error', text: 'The selected video source is unavailable.' });
      return;
    }
    if (getClipTrack(projectRef.current, clipId)?.locked) {
      setStatus({ type: 'error', text: 'Unlock the video track before extracting audio.' });
      return;
    }
    if (hasExtractedAudioClip(projectRef.current, clipId)) {
      setStatus({ type: 'error', text: 'MP3 audio has already been extracted from this clip.' });
      return;
    }

    setPlaying(false);
    setExtractingAudioClipId(clipId);
    const controller = new AbortController();
    audioExtractionAbortRef.current = controller;
    try {
      const {
        extractAudioToMp3InBrowser,
        loadBrowserFFmpeg,
      } = await import('./export/index.js');
      const ffmpeg = ffmpegRef.current || await loadBrowserFFmpeg({
        signal: controller.signal,
      });
      ffmpegRef.current = ffmpeg;
      const result = await extractAudioToMp3InBrowser({
        clip: sourceClip,
        project: projectRef.current,
        ffmpeg,
        mediaRegistry: mediaRegistryRef.current,
        signal: controller.signal,
      });
      const currentSourceClip = findClipById(projectRef.current, clipId);
      const sourceChanged = !currentSourceClip
        || currentSourceClip.type !== 'video'
        || currentSourceClip.mediaId !== sourceClip.mediaId
        || currentSourceClip.sourceUrl !== sourceClip.sourceUrl
        || currentSourceClip.sourceStart !== sourceClip.sourceStart
        || currentSourceClip.duration !== sourceClip.duration
        || currentSourceClip.playbackRate !== sourceClip.playbackRate;
      if (sourceChanged) {
        throw new Error('The selected video changed before MP3 extraction finished.');
      }
      if (getClipTrack(projectRef.current, clipId)?.locked) {
        throw new Error('Unlock the video track before attaching extracted audio.');
      }
      if (hasExtractedAudioClip(projectRef.current, clipId)) {
        throw new Error('MP3 audio has already been extracted from this clip.');
      }
      let asset;
      if (isBulkProject) {
        const file = new File([result.blob], result.fileName, { type: 'audio/mpeg' });
        const formData = new FormData();
        formData.append('file', file);
        formData.append('folderId', 'null');
        formData.append('tags', 'editor,timeline,audio,extracted');
        formData.append('campaignId', getActiveCampaignId());
        const response = await fetch(`${API_BASE_URL}/api/media/upload`, {
          method: 'POST',
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          body: formData,
        });
        if (!response.ok) {
          const payload = await response.json().catch(() => ({}));
          throw new Error(payload.message || 'The extracted MP3 could not be saved for the bulk project.');
        }
        const uploadedAudio = await response.json();
        asset = await createLibraryAsset({
          ...uploadedAudio,
          id: uploadedAudio._id || uploadedAudio.id || uploadedAudio.mediaId,
          mediaId: uploadedAudio._id || uploadedAudio.id || uploadedAudio.mediaId,
          name: uploadedAudio.name || uploadedAudio.filename || result.fileName,
          url: getMediaUrl(uploadedAudio.url),
          originalUrl: getMediaUrl(uploadedAudio.originalUrl || uploadedAudio.url),
          type: 'audio',
          duration: result.duration,
          mimeType: result.mimeType,
        });
      } else {
        asset = createGeneratedAudioAsset({
          blob: result.blob,
          fileName: result.fileName,
          duration: result.duration,
        });
      }
      const audioClip = createAudioClip({
        name: result.fileName,
        mediaId: asset.id,
        sourceUrl: asset.url,
        sourceType: asset.sourceType,
        mimeType: result.mimeType,
        sourceStart: 0,
        sourceDuration: result.duration,
        timelineStart: currentSourceClip.timelineStart,
        duration: result.duration,
        playbackRate: 1,
        volume: currentSourceClip.volume,
        muted: false,
        loop: false,
        metadata: {
          extractedFromClipId: currentSourceClip.id,
          format: 'mp3',
        },
      });

      setAssets((current) => [asset, ...current]);
      dispatch(editorActions.attachExtractedAudio(currentSourceClip.id, audioClip));
    } catch (error) {
      if (!controller.signal.aborted) {
        setStatus({ type: 'error', text: error.message || 'Could not extract MP3 audio.' });
      }
    } finally {
      if (audioExtractionAbortRef.current === controller) {
        audioExtractionAbortRef.current = null;
      }
      setExtractingAudioClipId(null);
    }
  }, [extractingAudioClipId, isBulkProject, setPlaying, token]);

  const saveProject = useCallback(() => {
    try {
      const snapshot = serializeProject(project);
      if (isBulkProject && bulkRowId) {
        const rows = getBulkRows();
        const rowIndex = rows.findIndex((row) => String(row.id) === String(bulkRowId));
        if (rowIndex < 0) throw new Error('The Bulk Planning Board row no longer exists.');
        if (snapshot === savedProjectRef.current && rows[rowIndex].editorProject) {
          setStatus({
            type: rows[rowIndex].editorProjectStale ? 'warning' : 'success',
            text: rows[rowIndex].editorProjectStale
              ? 'The board and timeline are out of sync. Adjust the timeline as needed, then save to make it the active version.'
              : 'This timeline is already saved. The existing exported result was kept.',
          });
          return true;
        }
        const savedSnapshot = persistProjectToBulkRow(project, bulkRowId, {
          clearResult: true,
        });
        savedProjectRef.current = savedSnapshot;
        bulkSyncedProjectRef.current = savedSnapshot;
        setStatus({ type: 'success', text: 'Timeline changes saved to the Bulk Planning Board row.' });
      } else {
        localStorage.setItem(DRAFT_STORAGE_KEY, snapshot);
        savedProjectRef.current = snapshot;
        const hasLocalUploads = project.tracks.some((track) => track.clips.some((clip) => (
          clip.sourceType === 'upload' && String(clip.sourceUrl || '').startsWith('blob:')
        )));
        setStatus({
          type: hasLocalUploads ? 'warning' : 'success',
          text: hasLocalUploads
            ? 'Draft metadata saved. Local uploads stay available only in this open browser session; use Media Library assets for reload-safe drafts.'
            : 'Draft saved in this browser.',
        });
      }
      return true;
    } catch (error) {
      setStatus({ type: 'error', text: error.message || 'Project could not be saved.' });
      return false;
    }
  }, [bulkRowId, isBulkProject, project]);

  const handleBack = useCallback(() => {
    if (bulkQueueState.running || exportState.exporting || savingResult || extractingAudioClipId) {
      setStatus({
        type: 'error',
        text: 'Finish or cancel the active export, upload, or audio extraction before leaving the editor.',
      });
      return;
    }

    // Smooth direct switching when editing a frame from Bulk Video Builder
    if (isBulkProject) {
      if (bulkRowId) {
        const currentProject = projectRef.current;
        const snapshot = serializeProject(currentProject);
        if (snapshot !== bulkSyncedProjectRef.current) {
          try {
            const savedSnapshot = persistProjectToBulkRow(currentProject, bulkRowId, {
              clearResult: true,
            });
            savedProjectRef.current = savedSnapshot;
            bulkSyncedProjectRef.current = savedSnapshot;
          } catch (error) {
            setStatus({
              type: 'error',
              text: error.message || 'Changes could not be synced to the Bulk Planning Board.',
            });
            return;
          }
        }
      }
      navigate('/media/bulk-builder', { replace: true });
      return;
    }

    // When opened directly as standalone video editor from tab: show confirmation alert dialog
    setShowExitDialog(true);
  }, [
    bulkQueueState.running,
    exportState.exporting,
    extractingAudioClipId,
    savingResult,
    bulkRowId,
    isBulkProject,
    navigate,
  ]);

  const handleConfirmExit = useCallback(() => {
    setShowExitDialog(false);
    try {
      const snapshot = serializeProject(projectRef.current);
      localStorage.setItem(DRAFT_STORAGE_KEY, snapshot);
      savedProjectRef.current = snapshot;
    } catch {
      setStatus({
        type: 'error',
        text: 'This browser could not save the project before leaving the editor.',
      });
      return;
    }
    navigate('/media', { replace: true });
  }, [navigate]);

  const openBulkVideoBuilder = useCallback(() => {
    if (bulkQueueState.running || exportState.exporting || savingResult || extractingAudioClipId) {
      setStatus({
        type: 'error',
        text: 'Finish or cancel the active export, upload, or audio extraction before opening the Bulk Video Builder.',
      });
      return;
    }
    if (!saveProject()) return;
    navigate('/media/bulk-builder');
  }, [
    bulkQueueState.running,
    exportState.exporting,
    extractingAudioClipId,
    navigate,
    saveProject,
    savingResult,
  ]);

  const handleClearTimeline = useCallback(() => {
    if (bulkQueueState.running || exportState.exporting || savingResult || extractingAudioClipId) {
      setStatus({
        type: 'error',
        text: 'Finish or cancel the active task before clearing the timeline.',
      });
      return;
    }

    const totalClips = project.tracks.reduce((count, track) => count + (track.clips?.length || 0), 0);
    if (totalClips > 0) {
      const confirmed = window.confirm('Are you sure you want to clear the timeline? All clips will be removed.');
      if (!confirmed) return;
    }

    setPlaying(false);
    seek(0);

    const freshProject = createEditorProject();
    dispatch(editorActions.loadProject(freshProject));

    try {
      localStorage.removeItem(DRAFT_STORAGE_KEY);
    } catch (_) {}

    savedProjectRef.current = serializeProject(freshProject);
    setAssets([]);
    setStatus({
      type: 'success',
      text: 'Timeline cleared.',
    });
  }, [bulkQueueState.running, exportState.exporting, extractingAudioClipId, project, savingResult, seek, setPlaying]);

  const openBulkQueueRow = useCallback((nextRowId) => {
    if (!isBulkProject || !nextRowId || String(nextRowId) === String(bulkRowId)) return;
    if (bulkQueueState.running || savingResult || exportState.exporting || extractingAudioClipId) {
      setStatus({
        type: 'error',
        text: 'Wait for the current export, upload, or audio extraction to finish before switching rows.',
      });
      return;
    }
    try {
      const currentProject = projectRef.current;
      const snapshot = serializeProject(currentProject);
      if (snapshot !== bulkSyncedProjectRef.current) {
        const savedSnapshot = persistProjectToBulkRow(currentProject, bulkRowId, {
          clearResult: true,
        });
        bulkSyncedProjectRef.current = savedSnapshot;
        savedProjectRef.current = savedSnapshot;
      }
      const rows = getBulkRows();
      if (!rows.some((row) => String(row.id) === String(nextRowId))) {
        throw new Error('That Bulk Planning Board row no longer exists.');
      }
      const nextParams = new URLSearchParams(searchParams);
      nextParams.set('mode', 'bulk');
      nextParams.set('rowId', String(nextRowId));
      navigate(`/media/editor?${nextParams.toString()}`, { replace: true });
    } catch (error) {
      setStatus({ type: 'error', text: error.message || 'Could not open that bulk project.' });
    }
  }, [
    bulkQueueState.running,
    bulkRowId,
    exportState.exporting,
    extractingAudioClipId,
    isBulkProject,
    navigate,
    savingResult,
    searchParams,
  ]);

  const loadExportFolders = useCallback(async () => {
    const campaignId = getActiveCampaignId();
    const queryKey = mediaLibraryKeys.folders(campaignId);
    const cached = queryClient.getQueryData(queryKey);
    setExportState((current) => ({
      ...current,
      folders: Array.isArray(cached) ? cached : (current.folders || []),
      foldersLoading: !Array.isArray(cached) || cached.length === 0,
      folderError: '',
      error: '',
    }));
    try {
      const payload = await queryClient.fetchQuery({
        queryKey,
        queryFn: async () => {
          const response = await fetch(`${API_BASE_URL}/api/media/folders${withCampaignScope()}`, {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
          });
          if (!response.ok) throw new Error('Unable to load Media Library folders.');
          return response.json();
        },
        staleTime: MEDIA_LIBRARY_STALE_TIME,
        gcTime: MEDIA_LIBRARY_GC_TIME,
      });
      const folders = Array.isArray(payload) ? payload : (payload.folders || []);
      setExportState((current) => ({
        ...current,
        folders,
        foldersLoading: false,
      }));
    } catch (error) {
      setExportState((current) => ({
        ...current,
        folders: cached || [],
        foldersLoading: false,
        folderError: error.message || 'Unable to load Media Library folders.',
      }));
    }
  }, [queryClient, token]);

  const openBulkExportDialog = useCallback(async (requestedRowIds = null) => {
    if (!isBulkProject || bulkExportQueue.isRunning) return;
    if (exportState.exporting || savingResult || extractingAudioClipId) {
      setStatus({
        type: 'error',
        text: 'Finish the current export, upload, or audio extraction before starting Bulk Queue.',
      });
      return;
    }

    try {
      const currentSnapshot = serializeProject(projectRef.current);
      if (currentSnapshot !== bulkSyncedProjectRef.current) {
        const savedSnapshot = persistProjectToBulkRow(projectRef.current, bulkRowId, {
          clearResult: true,
        });
        bulkSyncedProjectRef.current = savedSnapshot;
        savedProjectRef.current = savedSnapshot;
      }

      const requestedKeys = Array.isArray(requestedRowIds)
        ? new Set(requestedRowIds.map(String).filter(Boolean))
        : null;
      const rowIds = bulkQueueRows
        .filter((row) => {
          const rowId = String(row.id);
          if (requestedKeys ? !requestedKeys.has(rowId) : row.status === 'done') return false;
          const rowProject = rowId === String(bulkRowId)
            ? projectRef.current
            : row.editorProject;
          return rowProject && calculateProjectDuration(rowProject) > 0;
        })
        .map((row) => String(row.id));

      if (rowIds.length === 0) {
        setStatus({
          type: 'error',
          text: requestedKeys
            ? 'The chosen videos are not ready to export.'
            : 'There are no pending bulk videos ready to export.',
        });
        return;
      }

      bulkExportQueue.reset();
      void loadExportFolders();
      bulkExportAutoStartRef.current = true;
      setExportState(createEmptyExportState({
        open: true,
        mode: 'bulk',
        rowIds,
        phase: 'config',
        format: 'video',
      }));
    } catch (error) {
      setStatus({ type: 'error', text: error.message || 'Unable to prepare bulk export.' });
    }
  }, [
    bulkExportQueue,
    bulkQueueRows,
    bulkRowId,
    exportState.exporting,
    extractingAudioClipId,
    isBulkProject,
    loadExportFolders,
    savingResult,
  ]);

  const generateExportCaptions = useCallback(async (specificRowIds = null) => {
    if (exportState.mode !== 'bulk') {
      if (!exportState.resultUrl || exportState.generatingCaptions) return;
      setExportState((current) => ({ ...current, generatingCaptions: true, error: '' }));
      try {
        const response = await fetch(`${API_BASE_URL}/api/ai/generate-caption${withCampaignScope()}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ videoName: project.name || 'video' }),
        });
        if (!response.ok) {
          const payload = await response.json().catch(() => ({}));
          throw new Error(payload.message || 'Failed to generate a caption.');
        }
        const payload = await response.json();
        setExportState((current) => ({
          ...current,
          generatedCaption: payload.caption || '',
        }));
      } catch (error) {
        setExportState((current) => ({
          ...current,
          error: error.message || 'Failed to generate a caption.',
        }));
      } finally {
        setExportState((current) => ({ ...current, generatingCaptions: false }));
      }
      return;
    }

    const targetRows = bulkQueueRows.filter((row) => {
      const isTarget = specificRowIds
        ? specificRowIds.includes(String(row.id))
        : exportState.rowIds.includes(String(row.id));
      return isTarget && Boolean(row.renderedVideoUrl);
    });
    if (targetRows.length === 0 || exportState.generatingCaptions) return;

    setExportState((current) => ({ ...current, generatingCaptions: true }));
    setStatus(null);
    try {
      for (const row of targetRows) {
        const response = await fetch(`${API_BASE_URL}/api/ai/generate-caption${withCampaignScope()}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ videoName: row.caption || 'short video' }),
        });
        if (!response.ok) {
          const payload = await response.json().catch(() => ({}));
          throw new Error(payload.message || 'Failed to generate one or more captions.');
        }
        const payload = await response.json();
        await updateStoredBulkRowById(row.id, (current) => ({
          ...current,
          generatedCaption: payload.caption || '',
        }), { source: 'editor-v2-bulk-captions' });
      }
      setStatus({
        type: 'success',
        text: `Captions generated successfully for ${targetRows.length} video${targetRows.length === 1 ? '' : 's'}!`,
      });
    } catch (error) {
      setStatus({ type: 'error', text: error.message || 'Failed to generate captions.' });
    } finally {
      setExportState((current) => ({ ...current, generatingCaptions: false }));
    }
  }, [bulkQueueRows, exportState.generatingCaptions, exportState.mode, exportState.resultUrl, exportState.rowIds, project.name, token]);

  const handleStartExport = useCallback(async (options = {}) => {
    const exportMode = options.mode || exportState.mode;
    const requestedFormat = exportMode === 'bulk'
      ? 'video'
      : project.output.exportFormat === 'audio' ? 'audio' : 'video';
    const isAudio = requestedFormat === 'audio';
    const folderId = options.folderId || exportState.folderId || 'root';
    const autoCaptions = Boolean(options.generateCaptions);

    if (exportMode === 'bulk') {
      const rowIds = exportState.rowIds;
      if (rowIds.length === 0) return;
      setPlaying(false);
      setExportState((current) => ({
        ...current,
        exporting: true,
        phase: 'rendering',
        format: requestedFormat,
        folderId,
        error: '',
      }));
      try {
        const summary = await bulkExportQueue.render(rowIds);
        const hasRendered = summary.succeeded.length > 0;
        setExportState((current) => ({
          ...current,
          exporting: false,
          phase: hasRendered ? 'ready-to-save' : 'complete',
        }));
        if (autoCaptions && hasRendered) {
          void generateExportCaptions(summary.succeeded);
        }
      } catch (error) {
        setExportState((current) => ({
          ...current,
          exporting: false,
          phase: 'complete',
          error: error.message || 'The bulk videos could not be rendered.',
        }));
      }
      return;
    }

    if (calculateProjectDuration(project) <= 0) {
      setExportState((current) => ({
        ...current,
        error: 'Add at least one clip before exporting.',
      }));
      return;
    }

    setPlaying(false);
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExportState((current) => ({
      ...current,
      open: true,
      exporting: true,
      phase: 'rendering',
      format: isAudio ? 'audio' : 'video',
      folderId,
      message: 'Loading media engine…',
      error: '',
    }));

    try {
      const {
        exportProjectAudioToMp3InBrowser,
        exportProjectWithBestAvailableEngine,
        loadBrowserFFmpeg,
      } = await import('./export/index.js');
      const ffmpeg = ffmpegRef.current || await loadBrowserFFmpeg({ signal: controller.signal });
      ffmpegRef.current = ffmpeg;
      const exportProject = isAudio
        ? exportProjectAudioToMp3InBrowser
        : exportProjectWithBestAvailableEngine;
      const result = await exportProject({
        project,
        ffmpeg,
        mediaRegistry: mediaRegistryRef.current,
        signal: controller.signal,
        onProgress: ({ progress, message }) => {
          setExportState((current) => ({
            ...current,
            progress: Math.round(Number(progress || 0) * 100),
            message,
          }));
        },
      });
      if (resultUrlRef.current) URL.revokeObjectURL(resultUrlRef.current);
      const resultUrl = URL.createObjectURL(result.blob);
      resultUrlRef.current = resultUrl;
      setExportState((current) => ({
        ...current,
        exporting: false,
        phase: 'ready-to-save',
        progress: 100,
        message: result.engine === 'webcodecs'
          ? 'Hardware-accelerated export complete.'
          : 'Export complete.',
        resultUrl,
        resultFileName: result.fileName,
        resultMimeType: result.mimeType || (isAudio ? 'audio/mpeg' : 'video/mp4'),
      }));
    } catch (error) {
      setExportState((current) => ({
        ...current,
        exporting: false,
        phase: 'config',
        error: error.message || `The ${isAudio ? 'audio' : 'video'} could not be exported.`,
      }));
    } finally {
      if (exportAbortRef.current === controller) exportAbortRef.current = null;
    }
  }, [bulkExportQueue, exportState.folderId, exportState.mode, exportState.rowIds, generateExportCaptions, project, setPlaying]);

  useEffect(() => {
    if (
      !bulkExportAutoStartRef.current
      || !exportState.open
      || exportState.mode !== 'bulk'
      || exportState.rowIds.length === 0
    ) return;

    bulkExportAutoStartRef.current = false;
    void handleStartExport({ mode: 'bulk', folderId: 'root' });
  }, [exportState.mode, exportState.open, exportState.rowIds, handleStartExport]);

  const openExportDialog = useCallback(() => {
    if (bulkQueueState.running) {
      setStatus({ type: 'error', text: 'Stop or finish the Bulk Queue before exporting this project.' });
      return;
    }
    if (resultUrlRef.current) {
      URL.revokeObjectURL(resultUrlRef.current);
      resultUrlRef.current = '';
    }
    const format = project.output.exportFormat === 'audio' ? 'audio' : 'video';
    void loadExportFolders();
    setExportState(createEmptyExportState({
      open: true,
      mode: 'single',
      rowIds: bulkRowId ? [String(bulkRowId)] : [],
      phase: 'rendering',
      format,
    }));
    void handleStartExport({ mode: 'single', folderId: 'root' });
  }, [
    bulkQueueState.running,
    bulkRowId,
    handleStartExport,
    loadExportFolders,
    project.output.exportFormat,
  ]);

  const selectedBulkExportRowIds = useMemo(() => {
    if (!isBulkProject || selectedBulkRowIds.length === 0) return [];
    const availableRowIds = new Set(bulkQueueRows.map((row) => String(row.id)));
    return selectedBulkRowIds
      .map(String)
      .filter((rowId) => availableRowIds.has(rowId));
  }, [bulkQueueRows, isBulkProject, selectedBulkRowIds]);
  const allBulkRowsSelected = isBulkProject
    && bulkQueueRows.length > 0
    && selectedBulkExportRowIds.length === bulkQueueRows.length;
  const universalExportLabel = allBulkRowsSelected
    ? `Export All (${bulkQueueRows.length})`
    : selectedBulkExportRowIds.length > 0
      ? `Export Selected (${selectedBulkExportRowIds.length})`
      : 'Export';
  const handleUniversalExport = useCallback(() => {
    if (isBulkProject && selectedBulkExportRowIds.length > 0) {
      void openBulkExportDialog(selectedBulkExportRowIds);
      return;
    }
    openExportDialog();
  }, [isBulkProject, openBulkExportDialog, openExportDialog, selectedBulkExportRowIds]);

  const saveResultToLibrary = useCallback(async (folderId = 'root') => {
    if (!resultUrlRef.current) return false;
    setSavingResult(true);
    try {
      const isAudioExport = exportState.format === 'audio';
      const blobResponse = await fetch(resultUrlRef.current);
      if (!blobResponse.ok) {
        throw new Error(`The exported ${isAudioExport ? 'audio' : 'video'} is no longer available.`);
      }
      const blob = await blobResponse.blob();
      const fallbackName = `${project.name || (isAudioExport ? 'audio' : 'video')}.${isAudioExport ? 'mp3' : 'mp4'}`;
      const fileName = exportState.resultFileName || fallbackName;
      const mimeType = exportState.resultMimeType || (isAudioExport ? 'audio/mpeg' : 'video/mp4');
      const formData = new FormData();
      formData.append('file', new File([blob], fileName, { type: mimeType }));
      formData.append('folderId', folderId && folderId !== 'root' ? String(folderId) : 'null');
      formData.append('tags', isAudioExport ? 'editor,timeline,audio' : 'editor,timeline');
      formData.append('campaignId', getActiveCampaignId());
      if (!isAudioExport) {
        formData.append('sourceUsage', JSON.stringify(getProjectSourceUsage(project)));
      }
      const generatedCaption = isAudioExport
        ? ''
        : String(exportState.generatedCaption || '').trim();
      if (generatedCaption) formData.append('caption', generatedCaption);
      const response = await fetch(`${API_BASE_URL}/api/media/upload`, {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: formData,
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.message || `Could not save the ${isAudioExport ? 'audio' : 'video'} to Media Library.`);
      }
      const uploadedMedia = await response.json();
      if (isBulkProject && bulkRowId && !isAudioExport) {
        const rows = getBulkRows();
        const rowIndex = rows.findIndex((row) => String(row.id) === String(bulkRowId));
        if (rowIndex < 0) throw new Error('The Bulk Planning Board row no longer exists.');
        const isDualVideo = localStorage.getItem('tw_bulk_builder_dual_video') !== 'false';
        const rowWithProject = projectToBulkRow(project, rows[rowIndex], {
          isDualVideo,
          clearResult: false,
        });
        const completedRow = sanitizeBulkRowForStorage({
          ...rowWithProject,
          ...getUploadedMediaSummary(uploadedMedia),
          resultVideoUrl: '',
          status: 'done',
        });
        const completedReservations = collectAgentReservations(completedRow);
        rows[rowIndex] = clearAgentReservationMetadata(completedRow);
        writeBulkRowsSnapshot(rows, { source: 'editor-v2', rowId: bulkRowId });
        if (completedReservations.length > 0) {
          queueAgentReservationReleases(completedReservations, getActiveCampaignId());
        }
        const savedSnapshot = serializeProject(project);
        savedProjectRef.current = savedSnapshot;
        bulkSyncedProjectRef.current = savedSnapshot;
        setStatus({
          type: 'success',
          text: 'Video added to Media Library and the Bulk Planning Board row was updated.',
        });
      } else {
        setStatus({
          type: 'success',
          text: `${isAudioExport ? 'Audio' : 'Video'} added to the Media Library.`,
        });
      }
      setExportState((current) => ({ ...current, open: false }));
      return true;
    } catch (error) {
      setExportState((current) => ({ ...current, error: error.message || 'Save failed.' }));
      return false;
    } finally {
      setSavingResult(false);
    }
  }, [bulkRowId, exportState.format, exportState.generatedCaption, exportState.resultFileName, exportState.resultMimeType, isBulkProject, project, token]);

  useEffect(() => {
    if (status?.type !== 'success') return undefined;
    const timeoutId = setTimeout(() => setStatus(null), 4000);
    return () => clearTimeout(timeoutId);
  }, [status]);

  const handleExportCaptionChange = useCallback((itemId, caption) => {
    if (exportState.mode !== 'bulk') {
      setExportState((current) => ({ ...current, generatedCaption: caption }));
      return;
    }
    updateStoredBulkRowById(itemId, (current) => ({
      ...current,
      generatedCaption: caption,
    }), { source: 'editor-v2-bulk-captions' }).catch((error) => {
      setStatus({ type: 'error', text: error.message || 'Failed to update the caption.' });
    });
  }, [exportState.mode]);

  const handleSaveExportToLibrary = useCallback(async (targetItemId = null, options = {}) => {
    const folderId = options.folderId || exportState.folderId || 'root';
    if (exportState.mode === 'bulk') {
      const savingOne = Boolean(targetItemId);
      const requestedRowIds = savingOne ? [String(targetItemId)] : exportState.rowIds;
      if (!savingOne) {
        setExportState((current) => ({ ...current, phase: 'saving' }));
      }
      try {
        const summary = await bulkExportQueue.saveRendered(requestedRowIds, {
          uploadOptions: { folderId },
        });
        const completed = summary.succeeded.length;
        const failed = summary.failed.length;
        if (!savingOne) {
          setExportState((current) => ({ ...current, phase: 'complete' }));
        }
        if (failed > 0) {
          setStatus({
            type: 'error',
            text: `${completed} video${completed === 1 ? '' : 's'} saved; ${failed} failed.`,
          });
        } else {
          setStatus({
            type: 'success',
            text: savingOne
              ? 'Video saved successfully to your Media Library!'
              : `${completed} video${completed === 1 ? '' : 's'} saved successfully!`,
          });
        }
        return true;
      } catch (error) {
        if (!savingOne) {
          setExportState((current) => ({ ...current, phase: 'complete' }));
        }
        setStatus({ type: 'error', text: error.message || 'The rendered videos could not be saved.' });
        return false;
      }
    }
    return saveResultToLibrary(folderId);
  }, [bulkExportQueue, exportState.folderId, exportState.mode, exportState.rowIds, saveResultToLibrary]);

  const handleCancelExport = useCallback(() => {
    if (exportState.mode === 'bulk') {
      bulkExportQueue.cancel();
      setExportState((current) => ({ ...current, exporting: false, phase: 'config' }));
    } else {
      exportAbortRef.current?.abort(new Error('Export cancelled by user.'));
      setExportState((current) => ({ ...current, exporting: false, phase: 'config' }));
    }
  }, [bulkExportQueue, exportState.mode]);

  const handleCloseExportDialog = useCallback(() => {
    if (exportState.exporting || bulkExportQueue.isRunning) return;
    bulkExportAutoStartRef.current = false;
    if (resultUrlRef.current) {
      URL.revokeObjectURL(resultUrlRef.current);
      resultUrlRef.current = '';
    }
    setExportState(createEmptyExportState());
    bulkExportQueue.reset();
  }, [bulkExportQueue, exportState.exporting]);

  return (
    <div className="video-editor-v2 flex h-[100dvh] min-w-[1080px] flex-col overflow-hidden bg-[#141416] text-[#f5f7fa] [color-scheme:dark]">
      <EditorToolbar
        projectName={project.name}
        output={project.output}
        canUndo={canUndo(state)}
        canRedo={canRedo(state)}
        isExporting={exportState.exporting || bulkQueueState.running}
        isBulkProject={isBulkProject}
        onProjectNameChange={(name) => dispatch(editorActions.renameProject(name))}
        onUndo={() => dispatch(editorActions.undo())}
        onRedo={() => dispatch(editorActions.redo())}
        onOpenProjectSettings={() => setProjectSettingsOpen(true)}
        onPreview={() => setPlaying(!isPlaying)}
        onExport={handleUniversalExport}
        exportLabel={universalExportLabel}
        onSaveProject={saveProject}
        onOpenBulkBuilder={openBulkVideoBuilder}
        onClearTimeline={handleClearTimeline}
        onBack={handleBack}
      />

      <div
        ref={editorLayoutRef}
        className="grid min-h-0 flex-1 grid-cols-[clamp(330px,25vw,400px)_minmax(0,1fr)_clamp(340px,26vw,420px)] overflow-hidden"
        style={{
          gridTemplateRows: `minmax(${WORKSPACE_MIN_HEIGHT}px, 1fr) ${timelineHeight}px`,
        }}
      >
        <MediaPanel
          key={isBulkProject ? 'bulk-editor-media' : 'single-editor-media'}
          className="col-start-1 row-span-2 row-start-1"
          token={token}
          activeTab={mediaPanelTab}
          onActiveTabChange={setMediaPanelTab}
          promoAssets={promoAssets}
          promoFolderName={promoFolderName}
          promoLoading={promoLoading}
          promoError={promoError}
          onOpenLibrary={(mode) => {
            setLibraryMode(mode);
            setLibraryOpen(true);
          }}
          libraryOpen={libraryOpen}
          libraryMode={libraryMode}
          onCloseLibrary={() => setLibraryOpen(false)}
          onSelectLibrary={handleLibrarySelection}
          onAddPromoAsset={addPromoAssetToTimeline}
          onAddText={addText}
          bulkQueue={isBulkProject ? {
            initiallyOpen: searchParams.get('panel') === 'bulk',
            rows: bulkQueueRows,
            currentRowId: bulkRowId,
            selectedRowIds: selectedBulkRowIds,
            queueState: bulkQueueState,
            disabled: bulkExportQueue.isRunning
              || exportState.exporting
              || savingResult
              || Boolean(extractingAudioClipId),
            onSelectionChange: setSelectedBulkRowIds,
            onOpenRow: openBulkQueueRow,
            onRetryFailed: () => openBulkExportDialog(
              bulkQueueRows.filter((row) => row.status === 'error').map((row) => row.id),
            ),
            onCancel: bulkExportQueue.cancel,
          } : null}
        />
        <InspectorPanel
          className="col-start-2 row-start-1"
          selectedClip={selectedClip}
          currentTime={currentTime}
          fps={project.output.fps}
          onUpdateClip={updateSelectedClip}
          onSeek={seek}
          onSetPlaybackRate={setSelectedClipPlaybackRate}
          onExtractAudio={extractSelectedVideoAudio}
          onGenerateText={() => {
            if (!selectedClip || selectedClip.type !== 'text') return;
            setTextAiSuggestions([]);
            setTextAiVibe('');
            setTextAiDrawerClipId(selectedClip.id);
          }}
          extractingAudio={Boolean(
            selectedClipId && extractingAudioClipId === selectedClipId
          )}
          extractAudioDisabled={extractAudioDisabled}
        />
        <div className="col-start-3 row-span-2 row-start-1 min-h-0">
          <PreviewStage
            project={project}
            currentTime={currentTime}
            duration={contentDuration}
            isPlaying={isPlaying}
            selectedClipId={selectedClipId}
            onSelectClip={(clipId) => dispatch(editorActions.selectClip(clipId))}
            onUpdateClip={(clipId, changes) => dispatch(editorActions.updateClip(clipId, changes))}
            onTogglePlay={() => setPlaying(!isPlaying)}
          />
        </div>

        <div
          id="video-editor-timeline"
          className={`relative row-start-2 h-full min-h-0 ${timelineExpandedToLeft
            ? 'z-40 col-span-2 col-start-1 ml-16'
            : 'col-span-1 col-start-2'}`}
        >
          <div
            role="separator"
            aria-label="Resize timeline height"
            aria-controls="video-editor-timeline"
            aria-orientation="horizontal"
            aria-valuemin={TIMELINE_MIN_HEIGHT}
            aria-valuemax={Math.round(timelineMaximum)}
            aria-valuenow={Math.round(timelineHeight)}
            aria-valuetext={`${Math.round(timelineHeight)} pixels high`}
            tabIndex={0}
            title="Drag to resize timeline. Use Arrow Up or Arrow Down when focused."
            onPointerDown={handleTimelineResizeStart}
            onPointerMove={handleTimelineResizeMove}
            onPointerUp={handleTimelineResizeEnd}
            onPointerCancel={handleTimelineResizeEnd}
            onLostPointerCapture={handleTimelineResizeEnd}
            onKeyDown={handleTimelineResizeKeyDown}
            className="absolute inset-x-0 -top-1 z-[70] h-3 cursor-row-resize touch-none outline-none"
          />

          <Timeline
            tracks={project.tracks}
            duration={project.output.maxDuration}
            fps={project.output.fps}
            currentTime={currentTime}
            selectedClipId={selectedClipId}
            rippleDeleteEnabled={rippleDeleteEnabled}
            magneticSnapping={magneticSnappingEnabled}
            expandedToLeft={timelineExpandedToLeft}
            className="h-full"
            onSeek={seek}
            onSelectClip={({ clipId }) => dispatch(editorActions.selectClip(clipId))}
            onMoveClip={({ clipId, timelineStart }) => dispatch(editorActions.moveClip(clipId, { timelineStart }))}
            onTrimClip={({ clipId, ...trim }) => dispatch(editorActions.trimClip(clipId, trim))}
            onSplitClip={({ clipId, time }) => dispatch(editorActions.splitClip(clipId, time))}
            onDeleteClip={({ clipId }) => dispatch(editorActions.deleteClip(clipId))}
            onRippleDeleteClip={({ clipId }) => dispatch(editorActions.rippleDeleteClip(clipId))}
            onRippleDeleteEnabledChange={setRippleDeleteEnabled}
            onMagneticSnappingChange={setMagneticSnappingEnabled}
            onExpandedToLeftChange={setTimelineExpandedToLeft}
            onDropItem={handleTimelineItemDrop}
            onRequestAudio={() => {
              setMediaPanelTab('audio');
              setLibraryMode('audio');
              setLibraryOpen(true);
            }}
          />
        </div>
      </div>

      {status?.text && (
        <button
          type="button"
          role={status.type === 'error' ? 'alert' : 'status'}
          onClick={() => setStatus(null)}
          style={{
            left: 'calc((100vw - clamp(340px, 26vw, 420px)) / 2)',
            bottom: timelineHeight + 12,
          }}
          // Above the full-screen ExportDialog (z-[100]) so save results stay visible.
          className={`fixed z-[110] max-w-md -translate-x-1/2 rounded-xl border px-4 py-2.5 text-[11px] font-bold shadow-lg ${
            status.type === 'success'
              ? 'border-emerald-400/30 bg-[#12251c] text-emerald-200'
              : status.type === 'warning'
                ? 'border-amber-400/30 bg-[#2a2213] text-amber-200'
                : 'border-red-400/30 bg-[#2a1519] text-red-200'
          }`}
        >
          {status.text}
        </button>
      )}

      {projectSettingsOpen && (
        <ProjectSettingsDialog
          output={project.output}
          onClose={() => setProjectSettingsOpen(false)}
          onApply={(settings) => {
            dispatch(editorActions.setOutputSettings(settings));
            setProjectSettingsOpen(false);
            setStatus({ type: 'success', text: 'Project settings updated.' });
          }}
        />
      )}

      {textAiTargetClip?.type === 'text' && (
        <CaptionDrawer
          targetRowId={textAiTargetClip.id}
          token={token}
          currentCaption={textAiTargetClip.text || ''}
          suggestions={textAiSuggestions}
          onSuggestionsChange={setTextAiSuggestions}
          vibe={textAiVibe}
          onVibeChange={setTextAiVibe}
          onApply={(text) => dispatch(editorActions.updateClip(textAiTargetClip.id, { text }))}
          onClose={() => setTextAiDrawerClipId(null)}
          title="Generate Text with AI"
          manualLabel="Type your text"
          manualPlaceholder="Enter text for this clip"
          applyLabel="Apply Text"
          mountToViewport
          side="left"
        />
      )}

      <ExportDialog
        open={exportState.open}
        mode={exportState.mode}
        items={exportDialogItems}
        projectName={project.name}
        format={exportState.format}
        exporting={exportState.exporting || bulkExportQueue.isRunning}
        progress={exportState.mode === 'bulk' ? Math.round(Number(bulkQueueState.progress || 0)) : exportState.progress}
        message={exportState.mode === 'bulk' ? bulkQueueState.message : exportState.message}
        error={exportState.error}
        phase={exportState.phase}
        resultUrl={exportState.resultUrl}
        resultFileName={exportState.resultFileName}
        resultMimeType={exportState.resultMimeType}
        saving={savingResult || exportState.phase === 'saving'}
        folders={exportState.folders}
        foldersLoading={exportState.foldersLoading}
        folderError={exportState.folderError}
        selectedFolderId={exportState.folderId}
        generatingCaptions={exportState.generatingCaptions}
        onFolderChange={(folderId) => setExportState((current) => ({
          ...current,
          folderId,
          error: '',
        }))}
        onLoadFolders={loadExportFolders}
        onStartExport={handleStartExport}
        onCancel={handleCancelExport}
        onClose={handleCloseExportDialog}
        onSaveToLibrary={handleSaveExportToLibrary}
        onGenerateCaptions={() => generateExportCaptions()}
        onCaptionChange={handleExportCaptionChange}
      />

      {/* Exit Confirmation Dialog Modal for Standalone Editor */}
      {showExitDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 animate-in fade-in duration-150">
          <div className="w-full max-w-md rounded-2xl border border-white/10 bg-[#121214] p-6 shadow-2xl text-white">
            <div className="flex items-center gap-3 text-[#c4b5fd] mb-4">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#7831d6]/10 border border-[#7831d6]/20 shrink-0">
                <LogOut className="h-5 w-5 text-[#c4b5fd]" />
              </div>
              <div>
                <h3 className="text-sm font-bold uppercase tracking-wider text-white">
                  Exit Video Editor
                </h3>
                <p className="text-xs text-zinc-400">
                  Return to Media Library
                </p>
              </div>
            </div>

            <p className="text-xs text-zinc-300 mb-6 leading-relaxed">
              Your current project changes will be automatically saved as a draft. Are you sure you want to leave the editor?
            </p>

            <div className="flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setShowExitDialog(false)}
                className="px-4 py-2 text-xs font-semibold text-zinc-300 hover:text-white rounded-lg hover:bg-white/10 transition"
              >
                Keep Editing
              </button>
              <button
                type="button"
                onClick={handleConfirmExit}
                className="flex items-center gap-2 px-4 py-2 text-xs font-bold text-white bg-[#7831d6] hover:bg-[#6825bc] rounded-lg shadow-md transition active:scale-95"
              >
                <LogOut className="h-3.5 w-3.5" />
                Save & Exit
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default VideoEditorV2;
