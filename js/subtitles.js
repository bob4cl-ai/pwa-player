/**
 * Unified Subtitle Track Manager
 *
 * Supports ALL subtitle sources in a single seamless `s` cycle:
 * 1. Embedded MP4/M4V/MOV text & closed captions (tx3g, text, wvtt, stpp, c608) — lazy on-demand
 * 2. Embedded MP4/M4V/MOV DVD VobSub bitmaps (mp4s/subp) — on-demand <canvas> SPU rendering
 * 3. Embedded MKV/WebM text subtitles (S_TEXT/UTF8, ASS, SSA, WEBVTT) — background Web Worker
 * 4. External .vtt and .srt subtitle files dropped or opened by the user
 * 5. Native browser-exposed video.textTracks (e.g. WebM VTT, HLS)
 */

import { formatTrackDisplayName, normalizeLanguageCode } from './languages.js';
import { loadMp4SubtitleTrackCues } from './container-tracks.js';
import { BitmapSubtitleRenderer } from './vobsub.js';

const SUBTITLE_EXT_RE = /\.(vtt|srt)$/i;

/**
 * Check if a File looks like a supported external subtitle track.
 * @param {File} file
 * @returns {boolean}
 */
export function isSubtitleFile(file) {
  return Boolean(file && SUBTITLE_EXT_RE.test(file.name));
}

/**
 * Format seconds as WebVTT timestamp HH:MM:SS.mmm.
 * @param {number} sec
 * @returns {string}
 */
function formatVttTimestamp(sec) {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const totalMs = Math.round(safe * 1000);
  const hrs = Math.floor(totalMs / 3600000);
  const mins = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return (
    `${String(hrs).padStart(2, '0')}:` +
    `${String(mins).padStart(2, '0')}:` +
    `${String(secs).padStart(2, '0')}.` +
    `${String(ms).padStart(3, '0')}`
  );
}

/**
 * Serialize an array of { start, end, text } cues to a WebVTT document.
 * @param {Array<{ start: number, end: number, text: string }>} cues
 * @returns {string}
 */
export function cuesToVtt(cues) {
  const lines = ['WEBVTT', ''];
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (!cue || !cue.text) continue;
    const end = cue.end > cue.start ? cue.end : cue.start + 2.5;
    lines.push(`${formatVttTimestamp(cue.start)} --> ${formatVttTimestamp(end)}`);
    lines.push(cue.text);
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Convert SubRip (.srt) text to WebVTT format.
 * @param {string} srtText
 * @returns {string}
 */
export function srtToVtt(srtText) {
  const normalized = srtText
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();

  // Replace SRT comma millisecond separators in timestamp lines (00:01:23,456 --> 00:01:25,789)
  const vttBody = normalized.replace(
    /(\d{2}:\d{2}:\d{2}),(\d{3})(\s*-->\s*)(\d{2}:\d{2}:\d{2}),(\d{3})/g,
    '$1.$2$3$4.$5'
  );

  return `WEBVTT\n\n${vttBody}\n`;
}

/**
 * Manages embedded (text, CEA-608, VobSub bitmap, MKV stream) and externally
 * attached subtitle tracks with clean Object URL & Worker lifecycle cleanup.
 */
export class SubtitleTrackManager {
  /**
   * @param {HTMLVideoElement} videoEl
   * @param {HTMLCanvasElement | null} bitmapCanvasEl
   * @param {() => void} [onTracksUpdated]
   */
  constructor(videoEl, bitmapCanvasEl = null, onTracksUpdated = () => {}) {
    this._video = videoEl;
    this._bitmapRenderer = bitmapCanvasEl ? new BitmapSubtitleRenderer(bitmapCanvasEl) : null;
    this._onTracksUpdated = onTracksUpdated;
    /** @type {Array<any>} */
    this._attached = [];
    /** @type {Map<number, any>} */
    this._byMkvTrackNumber = new Map();
    /** @type {Map<TextTrack, any>} */
    this._byTextTrack = new Map();
    this._currentFile = null;
    this._worker = null;
    this._sessionId = 0;
  }

  /**
   * Load an external .vtt or .srt File onto the video element and enable it.
   * @param {File} file
   * @returns {Promise<string>} Track display name
   */
  async addSubtitleFile(file) {
    const raw = await file.text();
    const isSrt = /\.srt$/i.test(file.name);
    const vttText = isSrt ? srtToVtt(raw) : (raw.trimStart().startsWith('WEBVTT') ? raw : `WEBVTT\n\n${raw}`);

    const blob = new Blob([vttText], { type: 'text/vtt;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const rawName = file.name.replace(SUBTITLE_EXT_RE, '') || 'External Subtitles';

    // Try to detect trailing language code in filenames like "movie.en.srt" or "movie.es.vtt"
    const langMatch = rawName.match(/(?:^|[._\-\s])([a-z]{2,3})$/i);
    const detectedLang = langMatch ? normalizeLanguageCode(langMatch[1]) : '';
    const displayName = formatTrackDisplayName({
      language: detectedLang,
      label: rawName,
      index: this._attached.length,
      kind: 'subtitle'
    });

    const trackEl = document.createElement('track');
    trackEl.kind = 'subtitles';
    trackEl.label = displayName;
    if (detectedLang) trackEl.srclang = detectedLang;
    trackEl.src = url;
    trackEl.default = false;

    this._video.appendChild(trackEl);
    const record = {
      mode: 'external',
      element: trackEl,
      url,
      displayName,
      language: detectedLang,
      cues: [],
      flushedCount: 0,
      ready: true,
      loaded: true
    };
    this._attached.push(record);
    if (trackEl.track) {
      this._byTextTrack.set(trackEl.track, record);
    }

    // Disable other tracks (including any active bitmap overlay) and show this track
    this.deactivateAll();
    if (trackEl.track) {
      trackEl.track.mode = 'showing';
    }

    this._onTracksUpdated();
    return displayName;
  }

  /**
   * Attach embedded subtitle tracks discovered in an MP4/M4V/MOV or MKV/WebM container.
   *
   * @param {File} file
   * @param {any} containerMeta
   * @returns {number} Number of embedded subtitle tracks attached
   */
  attachEmbeddedTracks(file, containerMeta) {
    if (!containerMeta || !containerMeta.subtitleTracks || containerMeta.subtitleTracks.length === 0) {
      return 0;
    }

    this._currentFile = file;
    const sessionId = this._sessionId;
    const tracks = containerMeta.subtitleTracks;

    // Count duplicate resolved languages so we know when to disambiguate (e.g. English vs English (CC))
    const langCounts = new Map();
    for (const t of tracks) {
      const norm = normalizeLanguageCode(t.language);
      if (norm) langCounts.set(norm, (langCounts.get(norm) || 0) + 1);
    }

    let defaultTrack = null;

    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      const normLang = normalizeLanguageCode(t.language);
      const duplicateLanguage = Boolean(normLang && (langCounts.get(normLang) || 0) > 1);
      const displayName = formatTrackDisplayName({
        language: t.language,
        label: t.label,
        index: i,
        duplicateLanguage,
        kind: 'subtitle',
        codec: t.codec || ''
      });

      const mode = t.mode || (containerMeta.mkvStreamInfo ? 'mkv-stream' : 'lazy-text');
      const blob = new Blob(['WEBVTT\n\n'], { type: 'text/vtt;charset=utf-8' });
      const url = URL.createObjectURL(blob);

      const trackEl = document.createElement('track');
      trackEl.kind = 'subtitles';
      trackEl.label = displayName;
      if (normLang) trackEl.srclang = normLang;
      trackEl.src = url;
      trackEl.default = false;

      const record = {
        mode,
        element: trackEl,
        url,
        sourceTrack: t,
        trackNumber: t.trackNumber,
        displayName,
        language: normLang || t.language || '',
        cues: Array.isArray(t.cues) ? t.cues : [],
        flushedCount: 0,
        ready: false,
        loaded: mode === 'bitmap' || (mode !== 'lazy-text'),
        loading: false
      };

      if (mode === 'mkv-stream' || mode === 'lazy-text') {
        trackEl.addEventListener('load', () => {
          if (this._sessionId !== sessionId) return;
          record.ready = true;
          if (trackEl.track && trackEl.track.mode === 'showing') {
            this._flushRecordCues(record);
          }
        }, { once: true });
      }

      this._video.appendChild(trackEl);
      this._attached.push(record);

      if (trackEl.track) {
        trackEl.track.mode = 'disabled';
        this._byTextTrack.set(trackEl.track, record);
      }

      if (typeof t.trackNumber === 'number') {
        this._byMkvTrackNumber.set(t.trackNumber, record);
      }

      if (t.isDefault && !defaultTrack && trackEl.track) {
        defaultTrack = trackEl.track;
      }
    }

    // Activate default embedded subtitle track if no other subtitle track is already showing
    const anyAlreadyShowing = Array.from(this._video.textTracks || []).some((tt) => tt.mode === 'showing');
    if (!anyAlreadyShowing && defaultTrack) {
      this.activateTrack(defaultTrack);
    }

    // Spawn background Web Worker to stream MKV/WebM embedded subtitle cues progressively
    if (containerMeta.mkvStreamInfo) {
      this._startMkvWorker(file, containerMeta.mkvStreamInfo, sessionId);
    }

    this._onTracksUpdated();
    return tracks.length;
  }

  /**
   * Disable all TextTracks and clear any active bitmap subtitle overlay.
   */
  deactivateAll() {
    const tracks = this._video.textTracks || [];
    for (let i = 0; i < tracks.length; i++) {
      tracks[i].mode = 'disabled';
    }
    if (this._bitmapRenderer) {
      this._bitmapRenderer.clear();
    }
  }

  /**
   * Activate a specific TextTrack (handling lazy MP4 text/CEA-608 loading,
   * VobSub bitmap canvas rendering, MKV streaming flush, or native/external tracks).
   * @param {TextTrack} textTrack
   */
  activateTrack(textTrack) {
    this.deactivateAll();
    if (!textTrack) return;

    textTrack.mode = 'showing';
    const record = this._byTextTrack.get(textTrack);
    if (!record) return;

    if (record.mode === 'bitmap') {
      if (this._bitmapRenderer && this._currentFile) {
        this._bitmapRenderer.setTrack(this._currentFile, record.sourceTrack);
        this._bitmapRenderer.update(this._video.currentTime || 0);
      }
      return;
    }

    if (record.mode === 'mkv-stream') {
      this._flushRecordCues(record);
      return;
    }

    if (record.mode === 'lazy-text') {
      if (record.loaded) {
        this._flushRecordCues(record);
      } else if (!record.loading && this._currentFile) {
        this._loadLazyMp4Track(record, this._sessionId);
      }
    }
  }

  async _loadLazyMp4Track(record, sessionId) {
    record.loading = true;
    try {
      const cues = await loadMp4SubtitleTrackCues(this._currentFile, record.sourceTrack);
      if (this._sessionId !== sessionId) return;
      record.cues = cues;
      record.loaded = true;
      record.loading = false;

      if (record.element.track && record.element.track.mode === 'showing') {
        this._flushRecordCues(record);
      }
    } catch {
      record.loading = false;
      record.loaded = true;
    }
  }

  /**
   * Update the VobSub bitmap subtitle canvas for the current playback time.
   * No-op when no bitmap subtitle track is active.
   * @param {number} currentTime
   */
  updateBitmapOverlay(currentTime) {
    if (this._bitmapRenderer) {
      this._bitmapRenderer.update(currentTime);
    }
  }

  _startMkvWorker(file, streamInfo, sessionId) {
    this._stopWorker();
    try {
      const workerUrl = new URL('./mkv-subtitle-worker.js', import.meta.url);
      const worker = new Worker(workerUrl);
      this._worker = worker;

      worker.addEventListener('message', (event) => {
        if (this._sessionId !== sessionId) return;
        const msg = event.data;
        if (!msg) return;

        if (msg.type === 'cues' && Array.isArray(msg.cues)) {
          const record = this._byMkvTrackNumber.get(msg.trackNumber);
          if (!record) return;
          for (let i = 0; i < msg.cues.length; i++) {
            record.cues.push(msg.cues[i]);
          }
          if (record.element.track && record.element.track.mode === 'showing') {
            this._flushRecordCues(record);
          }
        } else if (msg.type === 'done') {
          this._stopWorker();
        }
      });

      worker.addEventListener('error', () => {
        this._stopWorker();
      });

      worker.postMessage({ file, streamInfo });
    } catch {
      this._stopWorker();
    }
  }

  _stopWorker() {
    if (this._worker) {
      this._worker.terminate();
      this._worker = null;
    }
  }

  _flushRecordCues(record) {
    const track = record.element.track;
    if (!track || typeof VTTCue === 'undefined') return;
    if (!record.ready && track.cues === null) return;
    record.ready = true;

    while (record.flushedCount < record.cues.length) {
      const item = record.cues[record.flushedCount++];
      try {
        track.addCue(new VTTCue(item.start, item.end, item.text));
      } catch {
        // Ignore malformed cue timing
      }
    }
  }

  /**
   * Get stored metadata (displayName, language) for a TextTrack if managed by us.
   * @param {TextTrack} textTrack
   */
  getTrackInfo(textTrack) {
    return this._byTextTrack.get(textTrack) || null;
  }

  /**
   * Remove all externally and container-attached tracks, clear bitmap canvas,
   * terminate any active worker, and revoke all Object URLs.
   */
  clear() {
    this._sessionId += 1;
    this._currentFile = null;
    this._stopWorker();
    if (this._bitmapRenderer) {
      this._bitmapRenderer.clear();
    }
    for (const item of this._attached) {
      item.element.remove();
      URL.revokeObjectURL(item.url);
    }
    this._attached.length = 0;
    this._byMkvTrackNumber.clear();
    this._byTextTrack.clear();
  }
}
