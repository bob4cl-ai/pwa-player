/**
 * GPU-Accelerated Ping-Pong Reverse Playback Frame Buffer
 *
 * Why reverse playback via video.currentTime stutters:
 * Inter-frame codecs (H.264, HEVC, VP9, AV1) only store full keyframes every 1–5s.
 * Seeking backward frame-by-frame forces O(N^2) GOP re-decoding on every step.
 *
 * How this solves it smoothly and battery-efficiently:
 * - On the FIRST forward pass of a ping-pong loop (<= 30s), captures hardware-decoded
 *   frames into GPU ImageBitmaps via requestVideoFrameCallback within a strict memory budget.
 * - On EVERY reverse leg, draws those cached ImageBitmaps in reverse order onto a
 *   canvas overlay at full native frame rate with ZERO video seeking.
 * - Immediately releases all GPU textures (.close()) when ping-pong stops, loop changes,
 *   or a new video is loaded.
 */

const MAX_CACHE_DURATION_SEC = 30;
const MAX_CACHE_FRAMES = 360;
const MAX_MEMORY_BYTES = 140 * 1024 * 1024; // 140 MB strict GPU texture cap (Chromebook-safe)
const MAX_IN_FLIGHT = 2;

export class PingPongFrameCache {
  constructor() {
    /** @type {Array<{ time: number, bitmap: ImageBitmap }>} */
    this._frames = [];
    this._loopStart = null;
    this._loopEnd = null;
    this._frameDuration = 1 / 30;
    this._captureInterval = 1 / 30;
    this._targetWidth = 0;
    this._targetHeight = 0;
    this._startedNearLoopStart = false;
    this._complete = false;
    this._enabled = false;
    this._inFlight = 0;
    this._lastCapturedTime = -1;
    this._vfcId = 0;
    this._video = null;
    this._generation = 0;
  }

  get isComplete() {
    return this._complete && this._frames.length > 1;
  }

  get frameCount() {
    return this._frames.length;
  }

  get isSupported() {
    return typeof createImageBitmap === 'function';
  }

  /**
   * Configure (or keep existing) cache for a specific [loopStart, loopEnd] range.
   * @param {number} loopStart
   * @param {number} loopEnd
   * @param {HTMLVideoElement} videoEl
   * @param {number} frameDuration
   * @param {number} [viewportWidth=1280]
   */
  configure(loopStart, loopEnd, videoEl, frameDuration, viewportWidth = 1280) {
    if (
      this._loopStart === loopStart &&
      this._loopEnd === loopEnd &&
      this._video === videoEl &&
      this._enabled
    ) {
      return;
    }

    this.clear();
    if (!this.isSupported || !videoEl || !videoEl.videoWidth || !videoEl.videoHeight) {
      return;
    }

    const duration = loopEnd - loopStart;
    if (duration <= 0.05 || duration > MAX_CACHE_DURATION_SEC) {
      return;
    }

    const srcW = videoEl.videoWidth;
    const srcH = videoEl.videoHeight;
    const safeFrameDur = frameDuration > 0 ? frameDuration : (1 / 30);

    // Cap frame count to MAX_CACHE_FRAMES so long loops still stay smooth & bounded
    const rawFrameCount = Math.max(2, Math.ceil(duration / safeFrameDur) + 2);
    const plannedFrames = Math.min(rawFrameCount, MAX_CACHE_FRAMES);
    const captureInterval = rawFrameCount > MAX_CACHE_FRAMES
      ? duration / MAX_CACHE_FRAMES
      : safeFrameDur * 0.75;

    // Fit resolution inside both viewport cap (max 1280w) and strict GPU memory budget
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const maxDisplayW = Math.min(srcW, Math.min(1280, Math.max(640, Math.round(viewportWidth * dpr))));
    const aspect = srcH / srcW;
    let targetW = maxDisplayW;
    let targetH = Math.max(16, Math.round(targetW * aspect));

    const bytesPerFrame = targetW * targetH * 4;
    if (bytesPerFrame * plannedFrames > MAX_MEMORY_BYTES) {
      const scale = Math.sqrt(MAX_MEMORY_BYTES / (bytesPerFrame * plannedFrames));
      targetW = Math.max(240, Math.floor((targetW * scale) / 2) * 2);
      targetH = Math.max(136, Math.floor((targetW * aspect) / 2) * 2);
    }

    this._video = videoEl;
    this._loopStart = loopStart;
    this._loopEnd = loopEnd;
    this._frameDuration = safeFrameDur;
    this._captureInterval = captureInterval;
    this._targetWidth = targetW;
    this._targetHeight = targetH;
    this._enabled = true;
  }

  /**
   * Begin capturing frames on the forward leg until a full [loopStart..loopEnd] pass is cached.
   * No-op once complete (zero ongoing CPU/GPU cost on subsequent loop cycles).
   */
  startForwardCapture() {
    if (!this._enabled || this._complete || !this._video) return;
    if (this._vfcId) return;

    const video = this._video;
    const gen = this._generation;

    // If starting a fresh pass near loopStart, replace any partial first pass cleanly
    if (video.currentTime <= this._loopStart + Math.max(0.2, this._frameDuration * 3)) {
      if (!this._startedNearLoopStart && this._frames.length > 0) {
        this._disposeFrames();
      }
      this._startedNearLoopStart = true;
      this._lastCapturedTime = -1;
    }

    const captureFrame = (mediaTime) => {
      if (gen !== this._generation || !this._enabled || this._complete) return;
      if (mediaTime < this._loopStart - 0.05 || mediaTime > this._loopEnd + 0.08) return;
      if (this._frames.length >= MAX_CACHE_FRAMES) return;
      if (this._inFlight >= MAX_IN_FLIGHT) return;
      if (this._lastCapturedTime >= 0 && (mediaTime - this._lastCapturedTime) < this._captureInterval) {
        return;
      }
      if (video.readyState < 2) return;

      this._lastCapturedTime = mediaTime;
      this._inFlight += 1;

      const resizeOpts = (this._targetWidth < video.videoWidth || this._targetHeight < video.videoHeight)
        ? { resizeWidth: this._targetWidth, resizeHeight: this._targetHeight, resizeQuality: 'medium' }
        : undefined;

      createImageBitmap(video, resizeOpts)
        .then((bitmap) => {
          this._inFlight = Math.max(0, this._inFlight - 1);
          if (gen !== this._generation || !this._enabled || this._complete) {
            bitmap.close();
            return;
          }
          // Insert in timestamp order (almost always append)
          const len = this._frames.length;
          if (len === 0 || mediaTime >= this._frames[len - 1].time) {
            this._frames.push({ time: mediaTime, bitmap });
          } else {
            let idx = len;
            while (idx > 0 && this._frames[idx - 1].time > mediaTime) idx--;
            this._frames.splice(idx, 0, { time: mediaTime, bitmap });
          }
        })
        .catch(() => {
          this._inFlight = Math.max(0, this._inFlight - 1);
        });
    };

    if (typeof video.requestVideoFrameCallback === 'function') {
      const onVideoFrame = (_now, metadata) => {
        this._vfcId = 0;
        if (gen !== this._generation || !this._enabled || this._complete || video.paused) return;
        const t = metadata && Number.isFinite(metadata.mediaTime) ? metadata.mediaTime : video.currentTime;
        captureFrame(t);
        if (!this._complete && !video.paused && document.visibilityState !== 'hidden') {
          this._vfcId = video.requestVideoFrameCallback(onVideoFrame);
        }
      };
      this._vfcId = video.requestVideoFrameCallback(onVideoFrame);
    } else {
      const onRaf = () => {
        this._vfcId = 0;
        if (gen !== this._generation || !this._enabled || this._complete || video.paused) return;
        captureFrame(video.currentTime);
        if (!this._complete && !video.paused && document.visibilityState !== 'hidden') {
          this._vfcId = window.requestAnimationFrame(onRaf);
        }
      };
      this._vfcId = window.requestAnimationFrame(onRaf);
    }
  }

  /**
   * Called when the forward leg hits loopEnd to finalize capture if a full pass completed.
   */
  markForwardPassEnded() {
    this.stopForwardCapture();
    if (this._startedNearLoopStart && this._frames.length >= 2) {
      this._complete = true;
    }
  }

  stopForwardCapture() {
    if (!this._vfcId) return;
    if (this._video && typeof this._video.cancelVideoFrameCallback === 'function') {
      this._video.cancelVideoFrameCallback(this._vfcId);
    } else {
      window.cancelAnimationFrame(this._vfcId);
    }
    this._vfcId = 0;
  }

  /**
   * Check whether the cache holds frames covering `timeSec`.
   * @param {number} timeSec
   * @returns {boolean}
   */
  hasCoverageAt(timeSec) {
    if (this._frames.length < 2) return false;
    const first = this._frames[0].time;
    const last = this._frames[this._frames.length - 1].time;
    const tol = Math.max(0.2, this._frameDuration * 3);
    return timeSec >= first - tol && timeSec <= last + tol;
  }

  /**
   * Binary-search the cached frame closest to `timeSec` (O(log N)).
   * @param {number} timeSec
   * @returns {{ time: number, bitmap: ImageBitmap } | null}
   */
  getFrameAt(timeSec) {
    const frames = this._frames;
    const n = frames.length;
    if (n === 0) return null;
    if (timeSec <= frames[0].time) return frames[0];
    if (timeSec >= frames[n - 1].time) return frames[n - 1];

    let lo = 0;
    let hi = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (frames[mid].time < timeSec) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const after = frames[lo];
    const before = frames[Math.max(0, lo - 1)];
    return (Math.abs(after.time - timeSec) < Math.abs(timeSec - before.time)) ? after : before;
  }

  _disposeFrames() {
    for (let i = 0; i < this._frames.length; i++) {
      try {
        this._frames[i].bitmap.close();
      } catch {
        // Ignore already-closed bitmap
      }
    }
    this._frames.length = 0;
    this._lastCapturedTime = -1;
  }

  /**
   * Cancel active capture and immediately release all GPU ImageBitmap textures.
   */
  clear() {
    this._generation += 1;
    this.stopForwardCapture();
    this._disposeFrames();
    this._loopStart = null;
    this._loopEnd = null;
    this._startedNearLoopStart = false;
    this._complete = false;
    this._enabled = false;
    this._inFlight = 0;
    this._video = null;
  }
}
