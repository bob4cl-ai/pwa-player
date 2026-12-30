/**
 * PWA Player — Core Application Controller
 *
 * Design goals:
 * - Zero framework overhead, zero idle requestAnimationFrame loops, passive listeners
 * - GPU-composited transforms for timeline scrubbing & auto-hiding controls
 * - Full keyboard control matching ChromeOS / desktop video player ergonomics
 * - OS file manager integration (launchQueue / file_handlers) & drag-and-drop
 * - Embedded subtitle extraction (MP4/M4V/MOV & MKV/WebM) + external .vtt/.srt support
 * - Human-readable audio & subtitle language names (English, Spanish, French, etc.)
 * - Screen Wake Lock while actively playing (releasing on pause/end/critical battery)
 */

import { WakeLockManager } from './wakelock.js';
import { SubtitleTrackManager, isSubtitleFile } from './subtitles.js';
import { inspectContainerTracks } from './container-tracks.js';
import { PingPongFrameCache } from './pingpong.js';
import {
  formatTrackDisplayName,
  formatCompactPillLabel,
  normalizeLanguageCode
} from './languages.js';

const SUPPORTED_VIDEO_EXTENSIONS = [
  '.m4v', '.mp4', '.webm', '.mkv', '.mov', '.avi', '.divx', '.mpg', '.mpeg'
];

const VIDEO_EXT_RE = /\.(m4v|mp4|webm|mkv|mov|avi|divx|mpg|mpeg)$/i;
const CHROME_AUDIO_FLAG_URL = 'chrome://flags/#enable-experimental-web-platform-features';

const ASPECT_RATIOS = [
  { id: 'fit', label: 'Fit (Original)', shortLabel: 'Fit', className: 'aspect-fit' },
  { id: 'fill', label: 'Fill (Crop)', shortLabel: 'Fill', className: 'aspect-fill' },
  { id: '16-9', label: '16:9', shortLabel: '16:9', className: 'aspect-16-9' },
  { id: '4-3', label: '4:3', shortLabel: '4:3', className: 'aspect-4-3' },
  { id: '21-9', label: '21:9 (Cinema)', shortLabel: '21:9', className: 'aspect-21-9' },
  { id: 'stretch', label: 'Stretch', shortLabel: 'Stretch', className: 'aspect-stretch' }
];

const IDLE_HIDE_DELAY_MS = 2400;
const OSD_DURATION_MS = 1800;
const VOLUME_STEP = 0.05;
const SKIP_SHORT_SEC = 10;
const SKIP_LONG_SEC = 30;

// DOM Elements
const shell = document.getElementById('player-shell');
const video = document.getElementById('video-player');
const pingPongCanvas = document.getElementById('pingpong-canvas');
const pingPongCtx = pingPongCanvas ? pingPongCanvas.getContext('2d', { alpha: false }) : null;
const bitmapSubtitleCanvas = document.getElementById('bitmap-subtitle-canvas');
const videoStage = document.getElementById('video-stage');
const controlsContainer = document.getElementById('controls-container');
const controlsDock = controlsContainer ? controlsContainer.querySelector('.controls-dock') : null;
const topBar = document.getElementById('top-bar');
const mediaTitle = document.getElementById('media-title');
const loopBadge = document.getElementById('loop-badge');
const metaBadge = document.getElementById('meta-badge');
const wakeLockBadge = document.getElementById('wakelock-badge');

const playPauseBtn = document.getElementById('play-pause-btn');
const iconPlay = document.getElementById('icon-play');
const iconPause = document.getElementById('icon-pause');
const skipBackBtn = document.getElementById('skip-back-btn');
const skipForwardBtn = document.getElementById('skip-forward-btn');
const muteBtn = document.getElementById('mute-btn');
const iconVolHigh = document.getElementById('icon-vol-high');
const iconVolMuted = document.getElementById('icon-vol-muted');
const volumeSlider = document.getElementById('volume-slider');

const loopStartBtn = document.getElementById('loop-start-btn');
const loopEndBtn = document.getElementById('loop-end-btn');
const pingPongBtn = document.getElementById('pingpong-btn');

const subtitleBtn = document.getElementById('subtitle-btn');
const subtitleLabel = document.getElementById('subtitle-label');
const audioTrackBtn = document.getElementById('audio-track-btn');
const audioLabel = document.getElementById('audio-label');
const aspectRatioBtn = document.getElementById('aspect-ratio-btn');
const aspectLabel = document.getElementById('aspect-label');
const fullscreenBtn = document.getElementById('fullscreen-btn');
const iconFsEnter = document.getElementById('icon-fs-enter');
const iconFsExit = document.getElementById('icon-fs-exit');

const progressBar = document.getElementById('progress-bar');
const progressBuffered = document.getElementById('progress-buffered');
const progressLoopRange = document.getElementById('progress-loop-range');
const progressPlayed = document.getElementById('progress-played');
const loopMarkerStart = document.getElementById('loop-marker-start');
const loopMarkerEnd = document.getElementById('loop-marker-end');
const progressThumb = document.getElementById('progress-thumb');
const progressTooltip = document.getElementById('progress-tooltip');
const currentTimeEl = document.getElementById('current-time');
const totalTimeEl = document.getElementById('total-time');

const openFileBtn = document.getElementById('open-file-btn');
const emptyOpenBtn = document.getElementById('empty-open-btn');
const fileInput = document.getElementById('file-input');
const dropOverlay = document.getElementById('drop-overlay');

const osdPill = document.getElementById('osd-pill');
const errorBanner = document.getElementById('error-banner');
const errorMessage = document.getElementById('error-message');
const errorDismissBtn = document.getElementById('error-dismiss-btn');

const shortcutsBtn = document.getElementById('shortcuts-btn');
const emptyShortcutsBtn = document.getElementById('empty-shortcuts-btn');
const shortcutsModal = document.getElementById('shortcuts-modal');
const shortcutsCloseBtn = document.getElementById('shortcuts-close-btn');

const audioFlagModal = document.getElementById('audio-flag-modal');
const audioFlagCloseBtn = document.getElementById('audio-flag-close-btn');
const audioFlagOkBtn = document.getElementById('audio-flag-ok-btn');
const copyFlagUrlBtn = document.getElementById('copy-flag-url-btn');
const copyFlagLabel = document.getElementById('copy-flag-label');

// Application State
let currentObjectUrl = null;
let currentFileName = '';
let currentLoadSeq = 0;
let currentContainerMeta = null;
let hasMedia = false;
let aspectIndex = 0;
let lastNonZeroVolume = 1;
let isScrubbing = false;
let scrubRafId = 0;
let pendingScrubRatio = null;
let progressBarWidth = 0;
let idleTimerId = 0;
let osdTimerId = 0;
let copyResetTimerId = 0;
let dragDepth = 0;
let pointerInsideControls = false;
let lastPointerX = -1;
let lastPointerY = -1;
let lastDisplayedSecond = -1;

// A-B Loop, Ping-Pong & Frame-Step State
let loopStart = null;
let loopEnd = null;
let pingPong = false;
let isReversePlaying = false;
let suppressControlsOnPlay = false;
let reverseClockTime = 0;
let reverseLastPerfMs = 0;
let reverseRafId = 0;
let loopWatchId = 0;
let loopWatchUsesVfc = false;
let detectedFrameDuration = 1 / 30;
let hasExactFrameDuration = false;
let fpsSamplePrevMediaTime = -1;
let fpsSampleVfcId = 0;
let lastDrawnReverseFrame = null;
let hidePingPongCanvasTimer = 0;
let videoBrightness = 1;
let suppressMouseUntil = 0;

// Subsystems
const pingPongCache = new PingPongFrameCache();
const subtitleManager = new SubtitleTrackManager(video, bitmapSubtitleCanvas, () => {
  updateSubtitleUI();
});
const wakeLock = new WakeLockManager((active) => {
  wakeLockBadge.hidden = !active;
});

/* ==========================================================================
   Utilities
   ========================================================================== */

function clamp(value, min, max) {
  return value < min ? min : (value > max ? max : value);
}

/**
 * Format seconds as M:SS or H:MM:SS.
 * @param {number} seconds
 * @returns {string}
 */
function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const totalSec = Math.floor(seconds);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const secStr = secs < 10 ? `0${secs}` : `${secs}`;
  if (hrs > 0) {
    const minStr = mins < 10 ? `0${mins}` : `${mins}`;
    return `${hrs}:${minStr}:${secStr}`;
  }
  return `${mins}:${secStr}`;
}

/**
 * Format seconds with millisecond precision (M:SS.mmm) for frame-accurate loop feedback.
 * @param {number} seconds
 * @returns {string}
 */
function formatPreciseTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00.000';
  const base = formatTime(seconds);
  const ms = Math.floor((seconds - Math.floor(seconds)) * 1000);
  return `${base}.${String(ms).padStart(3, '0')}`;
}

/**
 * Show a brief On-Screen Display (OSD) status pill.
 * @param {string} text
 */
function showOSD(text) {
  osdPill.textContent = text;
  osdPill.classList.add('visible');
  window.clearTimeout(osdTimerId);
  osdTimerId = window.setTimeout(() => {
    osdPill.classList.remove('visible');
  }, OSD_DURATION_MS);
}

function showError(message) {
  errorMessage.textContent = message;
  errorBanner.hidden = false;
}

function hideError() {
  errorBanner.hidden = true;
}

function isFullscreen() {
  return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
}

function isAnyModalOpen() {
  return !shortcutsModal.hidden || !audioFlagModal.hidden;
}

/* ==========================================================================
   Controls Auto-Hide (Fullscreen & Idle Playback)
   ========================================================================== */

function clearIdleTimer() {
  if (idleTimerId) {
    window.clearTimeout(idleTimerId);
    idleTimerId = 0;
  }
}

function areControlsHidden() {
  return shell.classList.contains('controls-hidden');
}

function showControls(scheduleAutoHide = true) {
  const wasHidden = areControlsHidden();
  shell.classList.remove('controls-hidden');
  clearIdleTimer();

  if (wasHidden && hasMedia) {
    progressBarWidth = progressBar.clientWidth;
    updateTimelineUI(video.currentTime);
    updateBufferedUI();
  }

  if (scheduleAutoHide && shouldAutoHideControls()) {
    idleTimerId = window.setTimeout(() => {
      if (shouldAutoHideControls()) {
        shell.classList.add('controls-hidden');
      }
    }, IDLE_HIDE_DELAY_MS);
  }
}

function hideControlsImmediately() {
  clearIdleTimer();
  if (shouldAutoHideControls()) {
    shell.classList.add('controls-hidden');
  }
}

function isLoopActive() {
  return loopStart !== null && loopEnd !== null && loopEnd > loopStart;
}

function isEffectivelyPlaying() {
  return hasMedia && (isReversePlaying || (!video.paused && !video.ended));
}

function shouldAutoHideControls() {
  if (!hasMedia) return false;
  if (!isEffectivelyPlaying()) return false;
  if (isScrubbing || pointerInsideControls) return false;
  if (isAnyModalOpen()) return false;
  return true;
}

/* ==========================================================================
   Media Loading & File Handling (Picker, Drag-and-Drop, OS File Handlers)
   ========================================================================== */

function revokeCurrentMedia() {
  resetLoopState();
  stopFpsProbe();
  detectedFrameDuration = 1 / 30;
  hasExactFrameDuration = false;
  if (currentObjectUrl) {
    URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = null;
  }
  currentContainerMeta = null;
  subtitleManager.clear();
}

function isLikelyVideoFile(file) {
  if (!file) return false;
  if (file.type && file.type.startsWith('video/')) return true;
  return VIDEO_EXT_RE.test(file.name);
}

/**
 * Inspect container metadata asynchronously for audio track languages and embedded subtitles.
 * Never blocks video playback startup.
 * @param {File} file
 * @param {number} loadSeq
 */
async function loadContainerMetadata(file, loadSeq) {
  const meta = await inspectContainerTracks(file);
  if (loadSeq !== currentLoadSeq || !meta) return;

  currentContainerMeta = meta;
  if (meta.videoFrameDuration > 0) {
    detectedFrameDuration = meta.videoFrameDuration;
    hasExactFrameDuration = true;
    stopFpsProbe();
  }
  updateAudioTrackUI();

  if (meta.subtitleTracks && meta.subtitleTracks.length > 0) {
    subtitleManager.attachEmbeddedTracks(file, meta);
  }
  updateSubtitleUI();
}

/**
 * Load a local video File into the <video> element and begin playback.
 * @param {File} file
 */
async function loadVideoFile(file) {
  if (!file) return;

  if (isSubtitleFile(file)) {
    if (!hasMedia) {
      showOSD('Open a video first, then drop subtitles');
      return;
    }
    try {
      const label = await subtitleManager.addSubtitleFile(file);
      updateSubtitleUI();
      showOSD(`Subtitles: ${label}`);
    } catch {
      showError('Could not read the subtitle file.');
    }
    return;
  }

  hideError();
  revokeCurrentMedia();

  const loadSeq = ++currentLoadSeq;
  currentFileName = file.name || 'Untitled video';
  currentObjectUrl = URL.createObjectURL(file);
  hasMedia = true;
  pointerInsideControls = false;
  lastDisplayedSecond = -1;

  shell.classList.add('has-media');
  mediaTitle.textContent = currentFileName;
  document.title = `${currentFileName} — PWA Player`;
  metaBadge.hidden = true;

  // Reset timeline visuals cleanly before metadata loads
  currentTimeEl.textContent = '0:00';
  totalTimeEl.textContent = '0:00';
  setProgressVisual(0);
  progressBuffered.style.transform = 'scaleX(0)';

  video.src = currentObjectUrl;
  video.load();

  // Extract container audio language metadata & embedded subtitles in parallel
  loadContainerMetadata(file, loadSeq);

  updateMediaSessionMetadata(currentFileName);
  updateSubtitleUI();
  updateAudioTrackUI();
  showControls(true);

  try {
    await video.play();
  } catch (err) {
    // Autoplay may be deferred if not triggered by direct user gesture (e.g. file launch);
    // controls remain visible so the user can press Space/k or Play.
    if (err && err.name !== 'AbortError') {
      updatePlayPauseUI();
    }
  }
}

/**
 * Handle multiple dropped/selected files (e.g., a video + matching .srt/.vtt file together).
 * @param {FileList | File[]} files
 */
async function handleIncomingFiles(files) {
  const list = Array.from(files || []);
  if (list.length === 0) return;

  const videoFile = list.find(isLikelyVideoFile) || list.find((f) => !isSubtitleFile(f));
  const subtitleFiles = list.filter(isSubtitleFile);

  if (videoFile) {
    await loadVideoFile(videoFile);
  }

  for (const subFile of subtitleFiles) {
    if (hasMedia) {
      try {
        const label = await subtitleManager.addSubtitleFile(subFile);
        updateSubtitleUI();
        showOSD(`Subtitles: ${label}`);
      } catch {
        showError(`Could not load subtitle file: ${subFile.name}`);
      }
    } else {
      showOSD('Open a video file first to attach subtitles');
    }
  }
}

/**
 * Open OS native file picker (prefers File System Access API, falls back to <input type="file">).
 */
async function openFilePicker() {
  if (typeof window.showOpenFilePicker === 'function') {
    try {
      const handles = await window.showOpenFilePicker({
        multiple: true,
        excludeAcceptAllOption: false,
        types: [
          {
            description: 'Video files',
            accept: {
              'video/mp4': ['.mp4', '.m4v'],
              'video/x-m4v': ['.m4v'],
              'video/webm': ['.webm'],
              'video/x-matroska': ['.mkv'],
              'video/quicktime': ['.mov'],
              'video/x-msvideo': ['.avi', '.divx'],
              'video/divx': ['.divx'],
              'video/mpeg': ['.mpg', '.mpeg']
            }
          },
          {
            description: 'Subtitle files',
            accept: {
              'text/vtt': ['.vtt'],
              'application/x-subrip': ['.srt']
            }
          }
        ]
      });
      if (handles && handles.length > 0) {
        const files = await Promise.all(handles.map((h) => h.getFile()));
        await handleIncomingFiles(files);
      }
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      // Fall back to standard file input if picker API is blocked in current context
    }
  }

  fileInput.value = '';
  fileInput.click();
}

/**
 * Register OS File Manager Launch Queue consumer (Web App File Handling API).
 */
function initLaunchQueue() {
  if ('launchQueue' in window && typeof window.launchQueue.setConsumer === 'function') {
    window.launchQueue.setConsumer(async (launchParams) => {
      if (!launchParams || !launchParams.files || launchParams.files.length === 0) {
        return;
      }
      try {
        const files = await Promise.all(launchParams.files.map((handle) => handle.getFile()));
        await handleIncomingFiles(files);
      } catch {
        showError('Unable to read the file launched from the file manager.');
      }
    });
  }
}

/* ==========================================================================
   Audio & Subtitle Track Metadata Helpers
   ========================================================================== */

function getAudioTrackDisplayNames(audioTracks) {
  const count = audioTracks ? audioTracks.length : 0;
  const metaList = currentContainerMeta && Array.isArray(currentContainerMeta.audioTracks)
    ? currentContainerMeta.audioTracks
    : [];

  // Resolve languages first so we know if multiple tracks share the same language
  const resolved = [];
  const langCounts = new Map();

  for (let i = 0; i < count; i++) {
    const track = audioTracks[i];
    const meta = metaList[i] || null;
    const rawLang = (track.language && track.language.trim()) || (meta && meta.language) || '';
    const normLang = normalizeLanguageCode(rawLang);
    if (normLang) {
      langCounts.set(normLang, (langCounts.get(normLang) || 0) + 1);
    }
    resolved.push({
      language: rawLang,
      normLang,
      label: (track.label && track.label.trim()) || (meta && meta.label) || ''
    });
  }

  return resolved.map((entry, idx) => formatTrackDisplayName({
    language: entry.language,
    label: entry.label,
    index: idx,
    duplicateLanguage: Boolean(entry.normLang && (langCounts.get(entry.normLang) || 0) > 1),
    kind: 'audio'
  }));
}

function getAllSubtitleTracks() {
  return Array.from(video.textTracks || []).filter(
    (t) => t.kind === 'subtitles' || t.kind === 'captions' || t.kind === ''
  );
}

function getSubtitleTrackDisplayNames(tracks) {
  const langCounts = new Map();
  const entries = tracks.map((track) => {
    const info = subtitleManager.getTrackInfo(track);
    const rawLang = (track.language && track.language.trim()) || (info && info.language) || '';
    const normLang = normalizeLanguageCode(rawLang);
    if (normLang) langCounts.set(normLang, (langCounts.get(normLang) || 0) + 1);
    return {
      info,
      language: rawLang,
      normLang,
      label: (info && info.displayName) || (track.label && track.label.trim()) || ''
    };
  });

  return entries.map((entry, idx) => {
    if (entry.info && entry.info.displayName) {
      return entry.info.displayName;
    }
    return formatTrackDisplayName({
      language: entry.language,
      label: entry.label,
      index: idx,
      duplicateLanguage: Boolean(entry.normLang && (langCounts.get(entry.normLang) || 0) > 1),
      kind: 'subtitle'
    });
  });
}

/* ==========================================================================
   Playback Actions & Track / Aspect Ratio Cycling
   ========================================================================== */

async function togglePlayPause() {
  if (!hasMedia) {
    openFilePicker();
    return;
  }
  if (isReversePlaying) {
    const frozenTime = clamp(reverseClockTime, 0, video.duration || 0);
    stopReversePlayback(false);
    video.currentTime = frozenTime;
    hidePingPongCanvasAfterSeek();
    updatePlayPauseUI();
    wakeLock.deactivate();
    showControls(false);
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'paused';
    }
    showOSD('Paused');
    return;
  }
  if (video.paused || video.ended) {
    try {
      await video.play();
      showOSD('Play');
    } catch {
      showError('Unable to start playback for this file.');
    }
  } else {
    video.pause();
    showOSD('Paused');
  }
}

function skipBy(deltaSeconds) {
  if (!hasMedia || !Number.isFinite(video.duration)) return;
  const wasReverse = isReversePlaying;
  const baseTime = wasReverse ? reverseClockTime : video.currentTime;
  if (wasReverse) {
    stopReversePlayback(true);
  }
  const target = clamp(baseTime + deltaSeconds, 0, video.duration);
  video.currentTime = target;
  if (!areControlsHidden()) {
    updateTimelineUI(target);
  }
  if (wasReverse) {
    suppressControlsOnPlay = areControlsHidden();
    video.play().catch(() => {});
  }
  const sign = deltaSeconds > 0 ? '+' : '';
  showOSD(`${sign}${deltaSeconds}s · ${formatTime(target)}`);
}

/* ==========================================================================
   A-B Loop ([ / ]), Ping-Pong (p), and Paused Frame Stepping (, / .)
   ========================================================================== */

function hidePingPongCanvasImmediately() {
  if (hidePingPongCanvasTimer) {
    window.clearTimeout(hidePingPongCanvasTimer);
    hidePingPongCanvasTimer = 0;
  }
  lastDrawnReverseFrame = null;
  if (pingPongCanvas) {
    pingPongCanvas.hidden = true;
  }
}

/**
 * Keep the last reversed canvas frame visible until <video> finishes its seek
 * so there is zero black flash when handing back to native forward playback or pause.
 */
function hidePingPongCanvasAfterSeek() {
  if (!pingPongCanvas || pingPongCanvas.hidden) return;
  if (hidePingPongCanvasTimer) {
    window.clearTimeout(hidePingPongCanvasTimer);
  }
  const onSettled = () => {
    if (!isReversePlaying) {
      hidePingPongCanvasImmediately();
    }
  };
  video.addEventListener('seeked', onSettled, { once: true });
  hidePingPongCanvasTimer = window.setTimeout(onSettled, 250);
}

function drawReverseFrame(frame) {
  if (!frame || !frame.bitmap || !pingPongCanvas || !pingPongCtx) return false;
  if (frame === lastDrawnReverseFrame && !pingPongCanvas.hidden) return true;

  const w = frame.bitmap.width;
  const h = frame.bitmap.height;
  if (pingPongCanvas.width !== w || pingPongCanvas.height !== h) {
    pingPongCanvas.width = w;
    pingPongCanvas.height = h;
  }
  pingPongCtx.drawImage(frame.bitmap, 0, 0, w, h);
  pingPongCanvas.hidden = false;
  lastDrawnReverseFrame = frame;
  return true;
}

function ensurePingPongCacheReady() {
  if (!isLoopActive() || !pingPong) return;
  pingPongCache.configure(
    loopStart,
    loopEnd,
    video,
    detectedFrameDuration,
    videoStage.clientWidth || window.innerWidth || 1280
  );
  if (!video.paused && !video.ended && !isReversePlaying) {
    pingPongCache.startForwardCapture();
  }
}

function stopFpsProbe() {
  if (fpsSampleVfcId && typeof video.cancelVideoFrameCallback === 'function') {
    video.cancelVideoFrameCallback(fpsSampleVfcId);
  }
  fpsSampleVfcId = 0;
  fpsSamplePrevMediaTime = -1;
}

/**
 * One-shot lightweight FPS detection for containers without parsed stts/DefaultDuration
 * (e.g. AVI/MPG/MOV). Samples 2 consecutive frames then stops immediately.
 */
function startFpsProbeIfNeeded() {
  if (hasExactFrameDuration || fpsSampleVfcId || typeof video.requestVideoFrameCallback !== 'function') {
    return;
  }
  const onFrame = (_now, metadata) => {
    fpsSampleVfcId = 0;
    if (hasExactFrameDuration || !metadata || !Number.isFinite(metadata.mediaTime)) return;
    if (fpsSamplePrevMediaTime >= 0) {
      const delta = metadata.mediaTime - fpsSamplePrevMediaTime;
      if (delta >= 1 / 120 && delta <= 1 / 8) {
        detectedFrameDuration = delta;
        hasExactFrameDuration = true;
        fpsSamplePrevMediaTime = -1;
        return;
      }
    }
    fpsSamplePrevMediaTime = metadata.mediaTime;
    if (!video.paused && !video.ended) {
      fpsSampleVfcId = video.requestVideoFrameCallback(onFrame);
    }
  };
  fpsSampleVfcId = video.requestVideoFrameCallback(onFrame);
}

function stopLoopWatcher() {
  if (!loopWatchId) return;
  if (loopWatchUsesVfc && typeof video.cancelVideoFrameCallback === 'function') {
    video.cancelVideoFrameCallback(loopWatchId);
  } else {
    window.cancelAnimationFrame(loopWatchId);
  }
  loopWatchId = 0;
  loopWatchUsesVfc = false;
}

function stopReversePlayback(hideCanvasNow = true) {
  if (reverseRafId) {
    window.cancelAnimationFrame(reverseRafId);
    reverseRafId = 0;
  }
  isReversePlaying = false;
  if (hideCanvasNow) {
    hidePingPongCanvasImmediately();
  }
}

function resetLoopState() {
  stopLoopWatcher();
  stopReversePlayback(true);
  pingPongCache.clear();
  loopStart = null;
  loopEnd = null;
  pingPong = false;
  updateLoopUI();
}

function updateLoopUI() {
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;

  if (duration > 0 && loopStart !== null) {
    loopMarkerStart.style.left = `${(clamp(loopStart / duration, 0, 1) * 100).toFixed(3)}%`;
    loopMarkerStart.hidden = false;
  } else {
    loopMarkerStart.hidden = true;
  }

  if (duration > 0 && loopEnd !== null) {
    loopMarkerEnd.style.left = `${(clamp(loopEnd / duration, 0, 1) * 100).toFixed(3)}%`;
    loopMarkerEnd.hidden = false;
  } else {
    loopMarkerEnd.hidden = true;
  }

  if (duration > 0 && isLoopActive()) {
    const leftPct = clamp(loopStart / duration, 0, 1) * 100;
    const widthPct = Math.max(0.4, (clamp(loopEnd / duration, 0, 1) * 100) - leftPct);
    progressLoopRange.style.left = `${leftPct.toFixed(3)}%`;
    progressLoopRange.style.width = `${widthPct.toFixed(3)}%`;
    progressLoopRange.hidden = false;
  } else {
    progressLoopRange.hidden = true;
  }

  if (isLoopActive()) {
    const modeLabel = pingPong ? 'Ping-Pong' : 'Loop';
    loopBadge.textContent = `${modeLabel} ${formatTime(loopStart)}–${formatTime(loopEnd)}`;
    loopBadge.hidden = false;
  } else if (loopStart !== null) {
    loopBadge.textContent = `Loop A ${formatTime(loopStart)}`;
    loopBadge.hidden = false;
  } else if (loopEnd !== null) {
    loopBadge.textContent = `Loop B ${formatTime(loopEnd)}`;
    loopBadge.hidden = false;
  } else {
    loopBadge.hidden = true;
  }

  const startSet = loopStart !== null;
  const endSet = loopEnd !== null;
  const ppActive = pingPong && isLoopActive();

  if (loopStartBtn) {
    loopStartBtn.classList.toggle('is-active', startSet);
    loopStartBtn.setAttribute('aria-pressed', String(startSet));
    loopStartBtn.title = startSet
      ? `Clear loop start (${formatTime(loopStart)}) ([)`
      : 'Set / clear loop start ([)';
  }
  if (loopEndBtn) {
    loopEndBtn.classList.toggle('is-active', endSet);
    loopEndBtn.setAttribute('aria-pressed', String(endSet));
    loopEndBtn.title = endSet
      ? `Clear loop end (${formatTime(loopEnd)}) (])`
      : 'Set / clear loop end (])';
  }
  if (pingPongBtn) {
    pingPongBtn.classList.toggle('is-active', ppActive);
    pingPongBtn.setAttribute('aria-pressed', String(ppActive));
  }
}

function startLoopWatcher() {
  stopLoopWatcher();
  if (!isLoopActive() || video.paused || video.ended || isReversePlaying) return;
  if (document.visibilityState === 'hidden') return;

  if (pingPong) {
    ensurePingPongCacheReady();
  }

  const checkLoopBoundary = () => {
    loopWatchId = 0;
    if (!isLoopActive() || video.paused || isReversePlaying) return;

    if (video.currentTime >= loopEnd - 0.008) {
      if (pingPong) {
        enterReverseLeg();
        return;
      }
      video.currentTime = loopStart;
      if (!areControlsHidden() && !isScrubbing) {
        updateTimelineUI(loopStart);
      }
    }

    scheduleNextWatch();
  };

  const scheduleNextWatch = () => {
    if (!isLoopActive() || video.paused || isReversePlaying || document.visibilityState === 'hidden') {
      return;
    }
    if (typeof video.requestVideoFrameCallback === 'function') {
      loopWatchUsesVfc = true;
      loopWatchId = video.requestVideoFrameCallback(checkLoopBoundary);
    } else {
      loopWatchUsesVfc = false;
      loopWatchId = window.requestAnimationFrame(checkLoopBoundary);
    }
  };

  scheduleNextWatch();
}

function enterReverseLeg() {
  if (!isLoopActive() || !pingPong) return;
  stopLoopWatcher();
  stopReversePlayback(false);
  pingPongCache.markForwardPassEnded();

  isReversePlaying = true;
  video.pause();

  reverseClockTime = clamp(video.currentTime, loopStart, loopEnd);
  reverseLastPerfMs = performance.now();
  lastDrawnReverseFrame = null;
  updatePlayPauseUI();
  wakeLock.activate();

  // Draw the initial boundary frame immediately from cache if available
  if (pingPongCache.hasCoverageAt(reverseClockTime)) {
    drawReverseFrame(pingPongCache.getFrameAt(reverseClockTime));
  }

  const stepReverse = (now) => {
    reverseRafId = 0;
    if (!isReversePlaying || !isLoopActive() || !pingPong) return;
    if (document.visibilityState === 'hidden') return;

    const dt = Math.min(0.1, Math.max(0, (now - reverseLastPerfMs) / 1000));
    reverseLastPerfMs = now;
    reverseClockTime -= dt;

    if (reverseClockTime <= loopStart) {
      stopReversePlayback(false);
      video.currentTime = loopStart;
      if (!areControlsHidden() && !isScrubbing) {
        updateTimelineUI(loopStart);
      }
      suppressControlsOnPlay = areControlsHidden();
      hidePingPongCanvasAfterSeek();
      video.play().catch(() => {});
      return;
    }

    // Fast path: silky native-framerate GPU ImageBitmap blitting (zero backward video seeking!)
    if (pingPongCache.hasCoverageAt(reverseClockTime)) {
      const frame = pingPongCache.getFrameAt(reverseClockTime);
      drawReverseFrame(frame);
      if (!areControlsHidden() && !isScrubbing) {
        updateTimelineUI(reverseClockTime);
      }
    } else {
      // Fallback for uncaptured partial first pass or loops > 30s
      if (pingPongCanvas && !pingPongCanvas.hidden) {
        hidePingPongCanvasImmediately();
      }
      const minSeekStep = Math.max(0.02, detectedFrameDuration * 0.8);
      if (!video.seeking && Math.abs(video.currentTime - reverseClockTime) >= minSeekStep) {
        video.currentTime = reverseClockTime;
        if (!areControlsHidden() && !isScrubbing) {
          updateTimelineUI(reverseClockTime);
        }
      }
    }

    reverseRafId = window.requestAnimationFrame(stepReverse);
  };

  reverseRafId = window.requestAnimationFrame(stepReverse);
}

function beginLoopPlayback() {
  if (!isLoopActive()) return;
  stopLoopWatcher();
  stopReversePlayback(true);
  pingPongCache.clear();

  video.currentTime = loopStart;
  if (!areControlsHidden()) {
    updateTimelineUI(loopStart);
  }
  suppressControlsOnPlay = areControlsHidden();
  if (video.paused || video.ended) {
    video.play().catch(() => {});
  } else {
    startLoopWatcher();
  }
}

function stopLoopingKeepPlaying() {
  stopLoopWatcher();
  pingPong = false;
  pingPongCache.clear();
  if (isReversePlaying) {
    const resumeTime = clamp(reverseClockTime, 0, video.duration || 0);
    stopReversePlayback(false);
    video.currentTime = resumeTime;
    hidePingPongCanvasAfterSeek();
    suppressControlsOnPlay = areControlsHidden();
    video.play().catch(() => {});
  } else {
    hidePingPongCanvasImmediately();
  }
  updateLoopUI();
}

function toggleLoopStart() {
  if (!hasMedia || !Number.isFinite(video.duration) || video.duration <= 0) return;

  if (loopStart !== null) {
    loopStart = null;
    stopLoopingKeepPlaying();
    showOSD('Loop start cleared');
    return;
  }

  const t = clamp(isReversePlaying ? reverseClockTime : video.currentTime, 0, video.duration);
  if (loopEnd !== null) {
    if (Math.abs(t - loopEnd) < 0.05) {
      showOSD('Loop start and end must be distinct');
      return;
    }
    if (t > loopEnd) {
      loopStart = loopEnd;
      loopEnd = t;
    } else {
      loopStart = t;
    }
    updateLoopUI();
    beginLoopPlayback();
    showOSD(`Loop: ${formatPreciseTime(loopStart)} – ${formatPreciseTime(loopEnd)}`);
  } else {
    loopStart = t;
    updateLoopUI();
    showOSD(`Loop start: ${formatPreciseTime(loopStart)}`);
  }
}

function toggleLoopEnd() {
  if (!hasMedia || !Number.isFinite(video.duration) || video.duration <= 0) return;

  if (loopEnd !== null) {
    loopEnd = null;
    stopLoopingKeepPlaying();
    showOSD('Loop end cleared');
    return;
  }

  const t = clamp(isReversePlaying ? reverseClockTime : video.currentTime, 0, video.duration);
  if (loopStart !== null) {
    if (Math.abs(t - loopStart) < 0.05) {
      showOSD('Loop start and end must be distinct');
      return;
    }
    if (t < loopStart) {
      loopEnd = loopStart;
      loopStart = t;
    } else {
      loopEnd = t;
    }
    updateLoopUI();
    beginLoopPlayback();
    showOSD(`Loop: ${formatPreciseTime(loopStart)} – ${formatPreciseTime(loopEnd)}`);
  } else {
    loopEnd = t;
    updateLoopUI();
    showOSD(`Loop end: ${formatPreciseTime(loopEnd)}`);
  }
}

function togglePingPong() {
  if (!hasMedia) return;
  if (!isLoopActive()) {
    showOSD('Set loop start ([) and end (]) first');
    return;
  }

  pingPong = !pingPong;
  updateLoopUI();

  if (!pingPong) {
    pingPongCache.clear();
    if (isReversePlaying) {
      const resumeTime = clamp(reverseClockTime, 0, video.duration || 0);
      stopReversePlayback(false);
      video.currentTime = resumeTime;
      hidePingPongCanvasAfterSeek();
      suppressControlsOnPlay = areControlsHidden();
      video.play().catch(() => {});
    } else {
      hidePingPongCanvasImmediately();
    }
  } else {
    ensurePingPongCacheReady();
    if (!video.paused && !isReversePlaying) {
      startLoopWatcher();
    }
  }

  showOSD(pingPong ? 'Loop: Ping-Pong On' : 'Loop: Ping-Pong Off');
}

/**
 * Step one frame backward (-1) or forward (+1) when the video is paused.
 * @param {1 | -1} direction
 */
function stepFrame(direction) {
  if (!hasMedia || !Number.isFinite(video.duration) || video.duration <= 0) return;
  if (isEffectivelyPlaying()) return;

  const step = detectedFrameDuration || (1 / 30);
  const target = clamp(video.currentTime + (direction * step), 0, video.duration);
  video.currentTime = target;
  updateTimelineUI(target);
  const label = direction > 0 ? 'Frame +1' : 'Frame -1';
  showOSD(`${label} · ${formatPreciseTime(target)}`);
}

function adjustVolume(delta) {
  const baseVol = video.muted ? 0 : video.volume;
  const nextVol = clamp(Math.round((baseVol + delta) * 100) / 100, 0, 1);
  video.volume = nextVol;
  if (nextVol > 0) {
    lastNonZeroVolume = nextVol;
    if (video.muted) video.muted = false;
  } else {
    video.muted = true;
  }
  updateVolumeUI();
  showOSD(video.muted ? 'Muted' : `Volume: ${Math.round(nextVol * 100)}%`);
}

function toggleMute() {
  if (video.muted || video.volume === 0) {
    video.muted = false;
    video.volume = lastNonZeroVolume > 0 ? lastNonZeroVolume : 0.5;
    showOSD(`Volume: ${Math.round(video.volume * 100)}%`);
  } else {
    lastNonZeroVolume = video.volume;
    video.muted = true;
    showOSD('Muted');
  }
  updateVolumeUI();
}

async function toggleFullscreen() {
  try {
    if (isFullscreen()) {
      await exitFullscreen();
    } else {
      const target = document.documentElement || shell;
      if (target.requestFullscreen) {
        await target.requestFullscreen({ navigationUI: 'hide' });
      } else if (target.webkitRequestFullscreen) {
        target.webkitRequestFullscreen();
      }
    }
  } catch {
    showOSD('Fullscreen unavailable');
  }
}

async function exitFullscreen() {
  if (!isFullscreen()) return;
  try {
    if (document.exitFullscreen) {
      await document.exitFullscreen();
    } else if (document.webkitExitFullscreen) {
      document.webkitExitFullscreen();
    }
  } catch {
    // Ignore fullscreen exit errors
  }
}

function cycleAspectRatio() {
  const prev = ASPECT_RATIOS[aspectIndex];
  aspectIndex = (aspectIndex + 1) % ASPECT_RATIOS.length;
  const next = ASPECT_RATIOS[aspectIndex];

  video.classList.remove(prev.className);
  video.classList.add(next.className);
  if (pingPongCanvas) {
    pingPongCanvas.classList.remove(prev.className);
    pingPongCanvas.classList.add(next.className);
  }
  aspectLabel.textContent = next.shortLabel;
  aspectRatioBtn.classList.toggle('is-active', aspectIndex !== 0);
  showOSD(`Aspect Ratio: ${next.label}`);
}

/**
 * Cycle through embedded, native, and external subtitles / closed captions + Off.
 * @param {1 | -1} [direction=1] 1 for forward (`s`), -1 for reverse (`w`)
 */
function cycleSubtitles(direction = 1) {
  const tracks = getAllSubtitleTracks();

  if (tracks.length === 0) {
    subtitleBtn.classList.remove('is-active');
    subtitleLabel.textContent = 'CC';
    const hasBitmapSubs = Boolean(
      currentContainerMeta &&
      currentContainerMeta.unsupportedSubtitleTracks &&
      currentContainerMeta.unsupportedSubtitleTracks.length > 0
    );
    if (hasBitmapSubs) {
      showOSD('Embedded image subtitles (PGS/VobSub) unsupported — drop .vtt or .srt');
    } else {
      showOSD('Subtitles: None embedded (drop .vtt or .srt)');
    }
    return;
  }

  const displayNames = getSubtitleTrackDisplayNames(tracks);
  const currentIdx = tracks.findIndex((t) => t.mode === 'showing');
  const totalStates = tracks.length + 1; // 0..N-1 are tracks, N is Off
  const currentPos = currentIdx === -1 ? tracks.length : currentIdx;
  const nextPos = (currentPos + direction + totalStates) % totalStates;

  if (nextPos === tracks.length) {
    subtitleManager.deactivateAll();
    updateSubtitleUI();
    showOSD('Subtitles: Off');
  } else {
    const activeTrack = tracks[nextPos];
    subtitleManager.activateTrack(activeTrack);
    updateSubtitleUI();
    showOSD(`Subtitles: ${displayNames[nextPos]} (${nextPos + 1}/${tracks.length})`);
  }
}

/**
 * Cycle through audio tracks (`video.audioTracks`) displaying human-readable
 * language names (English, Spanish, French, etc.). If `video.audioTracks` is
 * not exposed by the browser, open the Chrome flag helper pop-up dialog.
 * @param {1 | -1} [direction=1] 1 for forward (`a`), -1 for reverse (`q`)
 */
function cycleAudioTracks(direction = 1) {
  const audioTracks = video.audioTracks;

  if (!audioTracks) {
    openAudioFlagModal();
    return;
  }

  const count = audioTracks.length;
  if (count === 0) {
    showOSD('Audio: No audio tracks in this file');
    return;
  }

  const displayNames = getAudioTrackDisplayNames(audioTracks);

  if (count === 1) {
    updateAudioTrackUI();
    showOSD(`Audio: ${displayNames[0]} (1/1)`);
    return;
  }

  let currentIdx = 0;
  for (let i = 0; i < count; i++) {
    if (audioTracks[i].enabled) {
      currentIdx = i;
      break;
    }
  }

  const nextIdx = (currentIdx + direction + count) % count;
  for (let i = 0; i < count; i++) {
    audioTracks[i].enabled = i === nextIdx;
  }

  // Nudge playback position slightly so Chromium flushes the audio pipeline to the new track
  if (!video.paused && Number.isFinite(video.currentTime)) {
    const t = video.currentTime;
    video.currentTime = t;
  }

  updateAudioTrackUI();
  showOSD(`Audio: ${displayNames[nextIdx]} (${nextIdx + 1}/${count})`);
}

/* ==========================================================================
   UI Sync Helpers (Minimal DOM Writes)
   ========================================================================== */

function updatePlayPauseUI() {
  const playing = isEffectivelyPlaying();
  iconPlay.toggleAttribute('hidden', playing);
  iconPause.toggleAttribute('hidden', !playing);
  playPauseBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
}

function updateVolumeUI() {
  const muted = video.muted || video.volume === 0;
  const pct = muted ? 0 : Math.round(video.volume * 100);
  iconVolHigh.toggleAttribute('hidden', muted);
  iconVolMuted.toggleAttribute('hidden', !muted);
  muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
  volumeSlider.value = String(pct);
  volumeSlider.style.setProperty('--vol-pct', `${pct}%`);
}

function updateFullscreenUI() {
  const fs = isFullscreen();
  iconFsEnter.toggleAttribute('hidden', fs);
  iconFsExit.toggleAttribute('hidden', !fs);
  fullscreenBtn.setAttribute('aria-label', fs ? 'Exit fullscreen' : 'Enter fullscreen');
  fullscreenBtn.classList.toggle('is-active', fs);

  // Measure progress bar width once after layout transition
  progressBarWidth = progressBar.clientWidth;
  if (!areControlsHidden()) {
    updateTimelineUI();
  }

  if (fs && hasMedia && !video.paused) {
    pointerInsideControls = false;
    showControls(true);
  } else {
    showControls(!video.paused);
  }
}

function updateSubtitleUI() {
  const tracks = getAllSubtitleTracks();
  const displayNames = getSubtitleTrackDisplayNames(tracks);
  const activeIdx = tracks.findIndex((t) => t.mode === 'showing');

  if (activeIdx >= 0) {
    const activeName = displayNames[activeIdx];
    subtitleBtn.classList.add('is-active');
    subtitleLabel.textContent = formatCompactPillLabel(activeName, 'CC');
    subtitleBtn.title = `Subtitles: ${activeName} (${activeIdx + 1}/${tracks.length}) — press s / w to cycle`;
  } else {
    subtitleBtn.classList.remove('is-active');
    subtitleLabel.textContent = 'CC';
    subtitleBtn.title = tracks.length > 0
      ? `${tracks.length} subtitle track${tracks.length === 1 ? '' : 's'} available — press s / w to show`
      : 'Cycle subtitles / CC (s forward · w reverse)';
  }
}

function updateAudioTrackUI() {
  const tracks = video.audioTracks;
  if (!tracks || tracks.length === 0) {
    audioTrackBtn.classList.remove('is-active');
    audioLabel.textContent = 'Audio';
    audioTrackBtn.title = tracks
      ? 'Cycle audio tracks (a forward · q reverse)'
      : 'Enable Chrome experimental flag for audio track switching (a / q)';
    return;
  }

  const displayNames = getAudioTrackDisplayNames(tracks);
  let activeIdx = 0;
  for (let i = 0; i < tracks.length; i++) {
    if (tracks[i].enabled) {
      activeIdx = i;
      break;
    }
  }

  const activeName = displayNames[activeIdx];
  audioTrackBtn.classList.toggle('is-active', tracks.length > 1);
  audioLabel.textContent = formatCompactPillLabel(activeName, 'Audio');
  audioTrackBtn.title = `Audio: ${activeName} (${activeIdx + 1}/${tracks.length}) — press a / q to cycle`;
}

/**
 * Apply progress bar scaleX and thumb translate3d (GPU-composited, zero reflow).
 * @param {number} ratio 0..1
 */
function setProgressVisual(ratio) {
  const r = clamp(ratio, 0, 1);
  progressPlayed.style.transform = `scaleX(${r})`;
  const width = progressBarWidth || progressBar.clientWidth || 0;
  progressThumb.style.setProperty('--thumb-x', `${(r * width).toFixed(2)}px`);
}

function updateTimelineUI(overrideTime = null) {
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
  const current = overrideTime !== null ? overrideTime : (Number.isFinite(video.currentTime) ? video.currentTime : 0);
  const ratio = duration > 0 ? clamp(current / duration, 0, 1) : 0;

  setProgressVisual(ratio);

  const wholeSec = Math.floor(current);
  if (wholeSec !== lastDisplayedSecond || overrideTime !== null) {
    lastDisplayedSecond = wholeSec;
    const formattedCurrent = formatTime(current);
    const formattedTotal = formatTime(duration);
    currentTimeEl.textContent = formattedCurrent;
    progressBar.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
    progressBar.setAttribute('aria-valuetext', `${formattedCurrent} of ${formattedTotal}`);
  }
}

function updateBufferedUI() {
  const duration = video.duration;
  if (!Number.isFinite(duration) || duration <= 0 || video.buffered.length === 0) {
    progressBuffered.style.transform = 'scaleX(0)';
    return;
  }
  const end = video.buffered.end(video.buffered.length - 1);
  progressBuffered.style.transform = `scaleX(${clamp(end / duration, 0, 1)})`;
}

/* ==========================================================================
   Media Session API (Native ChromeOS Media Keys & Notification Controls)
   ========================================================================== */

function updateMediaSessionMetadata(title) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title,
      artist: 'PWA Player',
      artwork: [
        { src: './icons/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: './icons/icon-512.png', sizes: '512x512', type: 'image/png' }
      ]
    });
  } catch {
    // Ignore if MediaMetadata is unavailable
  }
}

function initMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const safeSet = (action, handler) => {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      // Unsupported action on this platform
    }
  };
  safeSet('play', () => video.play().catch(() => {}));
  safeSet('pause', () => video.pause());
  safeSet('seekbackward', () => skipBy(-SKIP_SHORT_SEC));
  safeSet('seekforward', () => skipBy(SKIP_SHORT_SEC));
  safeSet('seekto', (details) => {
    if (details && Number.isFinite(details.seekTime) && Number.isFinite(video.duration)) {
      video.currentTime = clamp(details.seekTime, 0, video.duration);
      updateTimelineUI();
    }
  });
}

/* ==========================================================================
   Progress Bar Scrubbing (Pointer Capture + Single-Shot rAF Coalescing)
   ========================================================================== */

function getRatioFromPointer(clientX) {
  const rect = progressBar.getBoundingClientRect();
  progressBarWidth = rect.width;
  if (rect.width <= 0) return 0;
  return clamp((clientX - rect.left) / rect.width, 0, 1);
}

function updateTooltipPosition(clientX) {
  if (!hasMedia || !Number.isFinite(video.duration) || video.duration <= 0) return;
  const rect = progressBar.getBoundingClientRect();
  const x = clamp(clientX - rect.left, 0, rect.width);
  const ratio = rect.width > 0 ? x / rect.width : 0;
  progressTooltip.textContent = formatTime(ratio * video.duration);
  progressTooltip.style.setProperty('--tip-x', `${x.toFixed(1)}px`);
  progressBar.classList.add('show-tooltip');
}

function applyScrubRatio(ratio) {
  if (!hasMedia || !Number.isFinite(video.duration) || video.duration <= 0) return;
  const targetTime = ratio * video.duration;
  updateTimelineUI(targetTime);
  video.currentTime = targetTime;
}

progressBar.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  if (!hasMedia || !Number.isFinite(video.duration) || video.duration <= 0) return;

  if (isReversePlaying) {
    stopReversePlayback();
    updatePlayPauseUI();
  }

  isScrubbing = true;
  progressBar.classList.add('scrubbing');
  progressBar.setPointerCapture(e.pointerId);
  clearIdleTimer();

  const ratio = getRatioFromPointer(e.clientX);
  applyScrubRatio(ratio);
  updateTooltipPosition(e.clientX);
});

progressBar.addEventListener('pointermove', (e) => {
  if (hasMedia && Number.isFinite(video.duration) && video.duration > 0) {
    updateTooltipPosition(e.clientX);
  }
  if (!isScrubbing) return;

  pendingScrubRatio = getRatioFromPointer(e.clientX);
  if (!scrubRafId) {
    scrubRafId = window.requestAnimationFrame(() => {
      scrubRafId = 0;
      if (pendingScrubRatio !== null) {
        applyScrubRatio(pendingScrubRatio);
        pendingScrubRatio = null;
      }
    });
  }
});

function finishScrub(e) {
  if (!isScrubbing) return;
  isScrubbing = false;
  progressBar.classList.remove('scrubbing');
  if (scrubRafId) {
    window.cancelAnimationFrame(scrubRafId);
    scrubRafId = 0;
  }
  if (pendingScrubRatio !== null) {
    applyScrubRatio(pendingScrubRatio);
    pendingScrubRatio = null;
  }
  if (e && progressBar.hasPointerCapture(e.pointerId)) {
    progressBar.releasePointerCapture(e.pointerId);
  }
  showControls(true);
}

progressBar.addEventListener('pointerup', finishScrub);
progressBar.addEventListener('pointercancel', finishScrub);
progressBar.addEventListener('pointerleave', () => {
  if (!isScrubbing) {
    progressBar.classList.remove('show-tooltip');
  }
});

/* ==========================================================================
   Modal Dialog Helpers (Shortcuts & Audio Flag Notice)
   ========================================================================== */

function openShortcutsModal() {
  audioFlagModal.hidden = true;
  shortcutsModal.hidden = false;
  showControls(false);
  shortcutsCloseBtn.focus();
}

function closeShortcutsModal() {
  if (shortcutsModal.hidden) return;
  shortcutsModal.hidden = true;
  showControls(true);
}

function openAudioFlagModal() {
  shortcutsModal.hidden = true;
  audioFlagModal.hidden = false;
  copyFlagLabel.textContent = 'Copy';
  showControls(false);
  copyFlagUrlBtn.focus();
}

function closeAudioFlagModal() {
  if (audioFlagModal.hidden) return;
  audioFlagModal.hidden = true;
  showControls(true);
}

async function copyFlagUrl() {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(CHROME_AUDIO_FLAG_URL);
    } else {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById('audio-flag-url'));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('copy');
      sel.removeAllRanges();
    }
    copyFlagLabel.textContent = 'Copied!';
    window.clearTimeout(copyResetTimerId);
    copyResetTimerId = window.setTimeout(() => {
      copyFlagLabel.textContent = 'Copy';
    }, 1800);
  } catch {
    copyFlagLabel.textContent = 'Select & copy';
  }
}

/* ==========================================================================
   Event Wiring
   ========================================================================== */

// Video lifecycle events (native event-driven, zero polling!)
video.addEventListener('loadedmetadata', () => {
  totalTimeEl.textContent = formatTime(video.duration);
  progressBarWidth = progressBar.clientWidth;
  updateTimelineUI(video.currentTime);
  updateBufferedUI();
  updateSubtitleUI();
  updateAudioTrackUI();
  updateLoopUI();

  if (video.videoWidth && video.videoHeight) {
    metaBadge.textContent = `${video.videoWidth}×${video.videoHeight}`;
    metaBadge.hidden = false;
  }
});

video.addEventListener('timeupdate', () => {
  // Skip UI writes while scrubbing, hidden tab, or hidden controls to save battery
  if (document.visibilityState === 'hidden') return;
  subtitleManager.updateBitmapOverlay(video.currentTime);
  if (isLoopActive() && !video.paused && !isReversePlaying && video.currentTime >= loopEnd - 0.008) {
    if (pingPong) {
      enterReverseLeg();
    } else {
      video.currentTime = loopStart;
    }
  }
  if (isScrubbing || areControlsHidden()) return;
  updateTimelineUI();
});

video.addEventListener('seeked', () => {
  subtitleManager.updateBitmapOverlay(video.currentTime);
});

video.addEventListener('progress', () => {
  if (document.visibilityState === 'hidden' || areControlsHidden()) return;
  updateBufferedUI();
});

video.addEventListener('play', () => {
  const keepHidden = suppressControlsOnPlay || (isLoopActive() && areControlsHidden());
  suppressControlsOnPlay = false;

  updatePlayPauseUI();
  wakeLock.activate();
  startFpsProbeIfNeeded();
  if (isLoopActive()) {
    startLoopWatcher();
  }
  if (!keepHidden) {
    showControls(true);
  }
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'playing';
  }
});

video.addEventListener('pause', () => {
  stopLoopWatcher();
  stopFpsProbe();
  pingPongCache.stopForwardCapture();
  // video.pause() dispatches 'pause' asynchronously; keep controls hidden & wake lock active during ping-pong reverse leg
  if (isReversePlaying) return;

  updatePlayPauseUI();
  wakeLock.deactivate();
  showControls(false);
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'paused';
  }
});

video.addEventListener('ended', () => {
  stopLoopWatcher();
  stopFpsProbe();
  if (isLoopActive()) {
    if (pingPong) {
      enterReverseLeg();
    } else {
      video.currentTime = loopStart;
      suppressControlsOnPlay = areControlsHidden();
      video.play().catch(() => {});
    }
    return;
  }

  updatePlayPauseUI();
  wakeLock.deactivate();
  showControls(false);
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'paused';
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    stopLoopWatcher();
    pingPongCache.stopForwardCapture();
    if (reverseRafId) {
      window.cancelAnimationFrame(reverseRafId);
      reverseRafId = 0;
    }
  } else {
    if (isReversePlaying && isLoopActive() && pingPong) {
      enterReverseLeg();
    } else if (isLoopActive() && !video.paused && !video.ended) {
      startLoopWatcher();
    }
  }
});

video.addEventListener('volumechange', updateVolumeUI);

video.addEventListener('error', () => {
  wakeLock.deactivate();
  const code = video.error ? video.error.code : 0;
  let msg = `Unable to play "${currentFileName}".`;
  if (code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) {
    msg = `Your browser does not natively support the video/audio codec inside "${currentFileName}". Try converting or using an MP4 (H.264/AAC) or WebM (VP9/AV1) file.`;
  } else if (code === MediaError.MEDIA_ERR_DECODE) {
    msg = `A decoding error occurred while playing "${currentFileName}". The file may be corrupted or use an unsupported codec.`;
  }
  showError(msg);
  showControls(false);
});

// Listen for dynamically parsed native text/audio tracks
if (video.textTracks && typeof video.textTracks.addEventListener === 'function') {
  video.textTracks.addEventListener('addtrack', updateSubtitleUI);
  video.textTracks.addEventListener('removetrack', updateSubtitleUI);
  video.textTracks.addEventListener('change', updateSubtitleUI);
}

if (video.audioTracks && typeof video.audioTracks.addEventListener === 'function') {
  video.audioTracks.addEventListener('addtrack', updateAudioTrackUI);
  video.audioTracks.addEventListener('removetrack', updateAudioTrackUI);
  video.audioTracks.addEventListener('change', updateAudioTrackUI);
}

// Control button clicks
playPauseBtn.addEventListener('click', togglePlayPause);
skipBackBtn.addEventListener('click', () => skipBy(-SKIP_SHORT_SEC));
skipForwardBtn.addEventListener('click', () => skipBy(SKIP_SHORT_SEC));
muteBtn.addEventListener('click', toggleMute);
if (loopStartBtn) loopStartBtn.addEventListener('click', toggleLoopStart);
if (loopEndBtn) loopEndBtn.addEventListener('click', toggleLoopEnd);
if (pingPongBtn) pingPongBtn.addEventListener('click', togglePingPong);
subtitleBtn.addEventListener('click', () => cycleSubtitles(1));
audioTrackBtn.addEventListener('click', () => cycleAudioTracks(1));
aspectRatioBtn.addEventListener('click', cycleAspectRatio);
fullscreenBtn.addEventListener('click', toggleFullscreen);
openFileBtn.addEventListener('click', openFilePicker);
emptyOpenBtn.addEventListener('click', openFilePicker);
errorDismissBtn.addEventListener('click', hideError);

shortcutsBtn.addEventListener('click', openShortcutsModal);
emptyShortcutsBtn.addEventListener('click', openShortcutsModal);
shortcutsCloseBtn.addEventListener('click', closeShortcutsModal);
shortcutsModal.addEventListener('click', (e) => {
  if (e.target === shortcutsModal) closeShortcutsModal();
});

audioFlagCloseBtn.addEventListener('click', closeAudioFlagModal);
audioFlagOkBtn.addEventListener('click', closeAudioFlagModal);
copyFlagUrlBtn.addEventListener('click', copyFlagUrl);
audioFlagModal.addEventListener('click', (e) => {
  if (e.target === audioFlagModal) closeAudioFlagModal();
});

volumeSlider.addEventListener('input', () => {
  const val = clamp(Number(volumeSlider.value) / 100, 0, 1);
  video.volume = val;
  video.muted = val === 0;
  if (val > 0) lastNonZeroVolume = val;
  updateVolumeUI();
});

fileInput.addEventListener('change', () => {
  if (fileInput.files && fileInput.files.length > 0) {
    handleIncomingFiles(fileInput.files);
  }
});

/* ==========================================================================
   Touch Screen Gesture Controls
   - Tap near center: Play / Pause (tap edges toggles controls)
   - Slide up / down on right side: Volume up / down
   - Slide up / down on left side: Brightness up / down (GPU CSS filter)
   - Slide right / left along top or bottom: Timeline scrub forward / back
   ========================================================================== */

function applyVideoBrightness(nextValue) {
  videoBrightness = clamp(Math.round(nextValue * 100) / 100, 0.25, 1.5);
  const filterValue = Math.abs(videoBrightness - 1) < 0.005 ? '' : `brightness(${videoBrightness})`;
  video.style.filter = filterValue;
  if (pingPongCanvas) {
    pingPongCanvas.style.filter = filterValue;
  }
  showOSD(`Brightness: ${Math.round(videoBrightness * 100)}%`);
}

const activeTouchIds = new Set();
let touchState = null;
let touchScrubRafId = 0;
let pendingTouchScrubTarget = null;

function flushTouchScrub() {
  if (pendingTouchScrubTarget === null || !touchState) return;
  const target = pendingTouchScrubTarget;
  pendingTouchScrubTarget = null;
  video.currentTime = target;
  if (!areControlsHidden()) {
    updateTimelineUI(target);
  }
  const delta = Math.round(target - touchState.initialTime);
  const sign = delta >= 0 ? '+' : '';
  showOSD(`${sign}${delta}s · ${formatTime(target)}`);
}

videoStage.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'touch' || !hasMedia || isAnyModalOpen()) return;
  if (e.target !== videoStage && e.target !== video && e.target !== pingPongCanvas) return;

  activeTouchIds.add(e.pointerId);
  // Cancel single-finger gesture if multi-touch begins
  if (activeTouchIds.size > 1) {
    touchState = null;
    if (touchScrubRafId) {
      window.cancelAnimationFrame(touchScrubRafId);
      touchScrubRafId = 0;
    }
    pendingTouchScrubTarget = null;
    return;
  }

  const rect = videoStage.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  touchState = {
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    startRx: clamp((e.clientX - rect.left) / rect.width, 0, 1),
    startRy: clamp((e.clientY - rect.top) / rect.height, 0, 1),
    startTimeMs: performance.now(),
    rect,
    mode: 'pending', // 'pending' | 'volume' | 'brightness' | 'scrub' | 'ignore'
    initialVolume: video.muted ? 0 : video.volume,
    initialBrightness: videoBrightness,
    initialTime: isReversePlaying ? reverseClockTime : (Number.isFinite(video.currentTime) ? video.currentTime : 0),
    wasReverse: false
  };

  try {
    videoStage.setPointerCapture(e.pointerId);
  } catch {
    // Ignore capture error if pointer already released
  }
});

videoStage.addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'touch' || !touchState || e.pointerId !== touchState.pointerId) return;

  const dx = e.clientX - touchState.startX;
  const dy = e.clientY - touchState.startY;
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);

  if (touchState.mode === 'pending') {
    if (Math.hypot(dx, dy) < 10) return;

    if (absX > absY * 1.15) {
      // Horizontal slide along top or bottom band scrubs timeline
      if (touchState.startRy <= 0.28 || touchState.startRy >= 0.72) {
        touchState.mode = 'scrub';
        if (isReversePlaying) {
          touchState.wasReverse = true;
          stopReversePlayback(true);
        }
      } else {
        touchState.mode = 'ignore';
      }
    } else if (absY >= absX * 1.15) {
      // Vertical slide: right side = volume, left side = brightness
      if (touchState.startRx >= 0.55) {
        touchState.mode = 'volume';
      } else if (touchState.startRx <= 0.45) {
        touchState.mode = 'brightness';
      } else {
        touchState.mode = 'ignore';
      }
    } else {
      return;
    }
  }

  if (touchState.mode === 'volume') {
    const travel = Math.max(120, touchState.rect.height * 0.55);
    const nextVol = clamp(Math.round((touchState.initialVolume + (-dy / travel)) * 100) / 100, 0, 1);
    video.volume = nextVol;
    video.muted = nextVol === 0;
    if (nextVol > 0) lastNonZeroVolume = nextVol;
    updateVolumeUI();
    showOSD(video.muted ? 'Muted' : `Volume: ${Math.round(nextVol * 100)}%`);
  } else if (touchState.mode === 'brightness') {
    const travel = Math.max(120, touchState.rect.height * 0.55);
    applyVideoBrightness(touchState.initialBrightness + ((-dy / travel) * 1.25));
  } else if (touchState.mode === 'scrub') {
    if (!Number.isFinite(video.duration) || video.duration <= 0) return;
    const scrubSpan = Math.min(video.duration, 180);
    const deltaSec = (dx / Math.max(160, touchState.rect.width)) * scrubSpan;
    pendingTouchScrubTarget = clamp(touchState.initialTime + deltaSec, 0, video.duration);
    if (!touchScrubRafId) {
      touchScrubRafId = window.requestAnimationFrame(() => {
        touchScrubRafId = 0;
        flushTouchScrub();
      });
    }
  }
});

function finishTouchGesture(e) {
  if (e.pointerType !== 'touch') return;
  activeTouchIds.delete(e.pointerId);
  suppressMouseUntil = performance.now() + 500;

  if (!touchState || e.pointerId !== touchState.pointerId) return;
  const finished = touchState;

  if (touchScrubRafId) {
    window.cancelAnimationFrame(touchScrubRafId);
    touchScrubRafId = 0;
  }
  if (finished.mode === 'scrub') {
    flushTouchScrub();
    if (finished.wasReverse) {
      suppressControlsOnPlay = areControlsHidden();
      video.play().catch(() => {});
    }
  } else if (finished.mode === 'pending' && e.type === 'pointerup') {
    const elapsed = performance.now() - finished.startTimeMs;
    if (elapsed < 400) {
      // Keep center play/pause well above the bottom control bar area
      const inCenter =
        finished.startRx >= 0.30 && finished.startRx <= 0.70 &&
        finished.startRy >= 0.25 && finished.startRy <= 0.65;
      if (inCenter) {
        togglePlayPause();
      } else if (areControlsHidden()) {
        showControls(true);
      } else if (finished.startRy < 0.70) {
        hideControlsImmediately();
      } else {
        showControls(true);
      }
    }
  }

  touchState = null;
  pendingTouchScrubTarget = null;
  if (videoStage.hasPointerCapture && videoStage.hasPointerCapture(e.pointerId)) {
    videoStage.releasePointerCapture(e.pointerId);
  }
}

videoStage.addEventListener('pointerup', finishTouchGesture);
videoStage.addEventListener('pointercancel', finishTouchGesture);

// Mouse click / double-click on video stage (play/pause & fullscreen)
let stageClickTimer = 0;
videoStage.addEventListener('click', (e) => {
  if (!hasMedia || performance.now() < suppressMouseUntil) return;
  if (e.target !== videoStage && e.target !== video && e.target !== pingPongCanvas) return;
  showControls(true);

  if (stageClickTimer) {
    window.clearTimeout(stageClickTimer);
    stageClickTimer = 0;
    return;
  }
  stageClickTimer = window.setTimeout(() => {
    stageClickTimer = 0;
    togglePlayPause();
  }, 210);
});

videoStage.addEventListener('dblclick', (e) => {
  if (!hasMedia || performance.now() < suppressMouseUntil) return;
  if (e.target !== videoStage && e.target !== video && e.target !== pingPongCanvas) return;
  if (stageClickTimer) {
    window.clearTimeout(stageClickTimer);
    stageClickTimer = 0;
  }
  toggleFullscreen();
});

// Pointer activity reveals controls for mouse/pen; ignore touch gestures & synthetic 0px pointermove events
shell.addEventListener('pointermove', (e) => {
  if (!hasMedia) return;
  if (e.pointerType === 'touch' || performance.now() < suppressMouseUntil) return;
  const dx = Math.abs(e.clientX - lastPointerX);
  const dy = Math.abs(e.clientY - lastPointerY);
  if (lastPointerX >= 0 && dx < 4 && dy < 4) return;
  lastPointerX = e.clientX;
  lastPointerY = e.clientY;
  showControls(true);
}, { passive: true });

shell.addEventListener('pointerleave', () => {
  if (hasMedia && isEffectivelyPlaying() && !isScrubbing) {
    hideControlsImmediately();
  }
}, { passive: true });

const keepControlsOpen = (e) => {
  if (e && e.pointerType === 'touch') return;
  pointerInsideControls = true;
  showControls(false);
};
const allowControlsHide = (e) => {
  if (e && e.pointerType === 'touch') return;
  pointerInsideControls = false;
  showControls(true);
};

const dockTarget = controlsDock || controlsContainer;
dockTarget.addEventListener('pointerenter', keepControlsOpen, { passive: true });
dockTarget.addEventListener('pointerleave', allowControlsHide, { passive: true });
dockTarget.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'touch') {
    clearIdleTimer();
    suppressMouseUntil = performance.now() + 500;
  }
}, { passive: true });
dockTarget.addEventListener('pointerup', (e) => {
  if (e.pointerType === 'touch') {
    suppressMouseUntil = performance.now() + 500;
    showControls(true);
  }
}, { passive: true });
topBar.addEventListener('pointerenter', keepControlsOpen, { passive: true });
topBar.addEventListener('pointerleave', allowControlsHide, { passive: true });

// Fullscreen state changes
document.addEventListener('fullscreenchange', updateFullscreenUI);
document.addEventListener('webkitfullscreenchange', updateFullscreenUI);

// Keep progress bar width synced cleanly on window resize (no ResizeObserver polling)
window.addEventListener('resize', () => {
  progressBarWidth = progressBar.clientWidth;
  updateTimelineUI();
}, { passive: true });

// Drag and Drop from OS File Manager
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
  e.preventDefault();
  dragDepth += 1;
  dropOverlay.classList.add('active');
});

window.addEventListener('dragover', (e) => {
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});

window.addEventListener('dragleave', (e) => {
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    dropOverlay.classList.remove('active');
  }
});

window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.classList.remove('active');
  if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
    handleIncomingFiles(e.dataTransfer.files);
  }
});

/* ==========================================================================
   Global Keyboard Shortcuts
   ========================================================================== */

document.addEventListener('keydown', (e) => {
  // Never hijack browser/OS shortcuts with Ctrl, Alt, or Meta modifiers
  if (e.ctrlKey || e.altKey || e.metaKey) return;

  const activeTag = document.activeElement ? document.activeElement.tagName : '';
  const isTextInput = activeTag === 'INPUT' && document.activeElement.type !== 'range';
  if (isTextInput || activeTag === 'TEXTAREA') return;

  const key = e.key;
  const lower = key.toLowerCase();

  // Escape closes any open modal first, otherwise exits fullscreen
  if (key === 'Escape') {
    if (!audioFlagModal.hidden) {
      e.preventDefault();
      closeAudioFlagModal();
      return;
    }
    if (!shortcutsModal.hidden) {
      e.preventDefault();
      closeShortcutsModal();
      return;
    }
    if (isFullscreen()) {
      e.preventDefault();
      exitFullscreen();
    }
    return;
  }

  // ? toggles keyboard shortcuts dialog
  if (key === '?') {
    e.preventDefault();
    if (shortcutsModal.hidden) openShortcutsModal();
    else closeShortcutsModal();
    return;
  }

  if (isAnyModalOpen()) return;

  switch (lower) {
    case 'f':
      e.preventDefault();
      toggleFullscreen();
      break;

    case 'k':
      e.preventDefault();
      togglePlayPause();
      break;

    case ' ':
      // Prevent focused buttons from double-firing on Space
      e.preventDefault();
      togglePlayPause();
      break;

    case 'j':
      e.preventDefault();
      skipBy(-SKIP_SHORT_SEC);
      break;

    case 'l':
      e.preventDefault();
      skipBy(SKIP_SHORT_SEC);
      break;

    case 'r':
      e.preventDefault();
      cycleAspectRatio();
      break;

    case 's':
      e.preventDefault();
      cycleSubtitles(1);
      break;

    case 'w':
      e.preventDefault();
      cycleSubtitles(-1);
      break;

    case 'a':
      e.preventDefault();
      cycleAudioTracks(1);
      break;

    case 'q':
      e.preventDefault();
      cycleAudioTracks(-1);
      break;

    case 'm':
      e.preventDefault();
      toggleMute();
      break;

    case '[':
      e.preventDefault();
      toggleLoopStart();
      break;

    case ']':
      e.preventDefault();
      toggleLoopEnd();
      break;

    case 'p':
      e.preventDefault();
      togglePingPong();
      break;

    case ',':
      e.preventDefault();
      stepFrame(-1);
      break;

    case '.':
      e.preventDefault();
      stepFrame(1);
      break;

    case 'arrowleft':
      e.preventDefault();
      skipBy(-SKIP_LONG_SEC);
      break;

    case 'arrowright':
      e.preventDefault();
      skipBy(SKIP_LONG_SEC);
      break;

    case 'arrowup':
      e.preventDefault();
      adjustVolume(VOLUME_STEP);
      break;

    case 'arrowdown':
      e.preventDefault();
      adjustVolume(-VOLUME_STEP);
      break;

    default:
      break;
  }
});

// Cleanup resources when page unloads
window.addEventListener('pagehide', () => {
  wakeLock.destroy();
  revokeCurrentMedia();
});

/* ==========================================================================
   PWA Service Worker Registration & Initialization
   ========================================================================== */

function registerServiceWorker() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        // Registration may fail if opened via file://; app still works fully.
      });
    }, { once: true });
  }
}

// Initialize UI & platform integrations
updatePlayPauseUI();
updateVolumeUI();
updateFullscreenUI();
initMediaSession();
initLaunchQueue();
registerServiceWorker();

// Expose diagnostics for testing
window.__PWA_PLAYER__ = {
  supportedExtensions: SUPPORTED_VIDEO_EXTENSIONS,
  aspectRatios: ASPECT_RATIOS.map((a) => a.label),
  wakeLock
};
