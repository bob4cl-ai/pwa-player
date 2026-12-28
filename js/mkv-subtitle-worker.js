/**
 * Background Web Worker for Progressive MKV / WebM Embedded Subtitle Extraction
 *
 * Scans Matroska Clusters using a smart-skipping buffered reader over File.slice()
 * so 99%+ of video/audio SimpleBlock payloads are jumped over without being parsed.
 * Emits cue batches progressively so subtitles appear within milliseconds of playback.
 */

const textDecoder = new TextDecoder('utf-8', { fatal: false });
const CHUNK_SIZE = 1024 * 1024; // 1 MB sequential read window
const BATCH_FLUSH_SIZE = 40;

class SmartFileReader {
  /**
   * @param {File} file
   * @param {number} startPos
   * @param {number} limitPos
   */
  constructor(file, startPos, limitPos) {
    this.file = file;
    this.pos = startPos;
    this.limit = Math.min(limitPos, file.size);
    this.buf = new Uint8Array(0);
    this.bufStart = startPos;
    this.bufEnd = startPos;
  }

  async ensure(needed) {
    if (this.pos + needed <= this.bufEnd) return true;
    if (this.pos >= this.limit) return false;

    const readEnd = Math.min(this.pos + Math.max(CHUNK_SIZE, needed), this.limit);
    const ab = await this.file.slice(this.pos, readEnd).arrayBuffer();
    this.buf = new Uint8Array(ab);
    this.bufStart = this.pos;
    this.bufEnd = this.pos + this.buf.length;
    return this.pos + needed <= this.bufEnd;
  }

  skip(bytes) {
    this.pos = Math.min(this.limit, this.pos + bytes);
  }

  async readBytes(length) {
    if (length <= 0) return new Uint8Array(0);
    if (!(await this.ensure(length))) return null;
    const rel = this.pos - this.bufStart;
    const slice = this.buf.subarray(rel, rel + length);
    this.pos += length;
    return slice;
  }

  async readEbmlId() {
    if (!(await this.ensure(1))) return null;
    const first = this.buf[this.pos - this.bufStart];
    if (first === 0) return null;

    let len = 1;
    let mask = 0x80;
    while (len <= 4 && (first & mask) === 0) {
      mask >>= 1;
      len++;
    }
    if (len > 4 || !(await this.ensure(len))) return null;

    const rel = this.pos - this.bufStart;
    let id = 0;
    for (let i = 0; i < len; i++) {
      id = (id * 256) + this.buf[rel + i];
    }
    this.pos += len;
    return id;
  }

  async readEbmlSize() {
    if (!(await this.ensure(1))) return null;
    const first = this.buf[this.pos - this.bufStart];
    if (first === 0) return null;

    let len = 1;
    let mask = 0x80;
    while (len <= 8 && (first & mask) === 0) {
      mask >>= 1;
      len++;
    }
    if (len > 8 || !(await this.ensure(len))) return null;

    const rel = this.pos - this.bufStart;
    let value = first & (mask - 1);
    let allOnes = value === (mask - 1);
    for (let i = 1; i < len; i++) {
      const b = this.buf[rel + i];
      if (b !== 0xff) allOnes = false;
      value = (value * 256) + b;
    }
    this.pos += len;
    return allOnes ? -1 : value;
  }

  async readUintBE(length) {
    const bytes = await this.readBytes(length);
    if (!bytes) return 0;
    let val = 0;
    for (let i = 0; i < bytes.length; i++) {
      val = (val * 256) + bytes[i];
    }
    return val;
  }
}

function readVintFromBuffer(bytes, offset) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 4 || offset + len > bytes.length) return null;
  let value = first & (mask - 1);
  for (let i = 1; i < len; i++) {
    value = (value * 256) + bytes[offset + i];
  }
  return { value, length: len };
}

/**
 * Clean Matroska subtitle payload text for WebVTT rendering.
 * @param {string} rawText
 * @param {string} codec
 * @returns {string}
 */
function formatMkvSubtitleText(rawText, codec) {
  let text = rawText.replace(/\0+$/g, '').replace(/\r\n?/g, '\n');

  if (codec === 'S_TEXT/ASS' || codec === 'S_TEXT/SSA') {
    // MKV ASS/SSA block payload has 8 comma-separated header fields before dialogue text:
    // ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text
    let commaCount = 0;
    let textStart = 0;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 44) { // ','
        commaCount++;
        if (commaCount === 8) {
          textStart = i + 1;
          break;
        }
      }
    }
    if (commaCount >= 8) {
      text = text.slice(textStart);
    }

    // Remove ASS override tags {...}, convert \N / \n to newline and \h to space
    text = text
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\\h/g, ' ');
  } else if (codec === 'S_TEXT/UTF8') {
    // Strip font tags while keeping standard WebVTT <i>, <b>, <u> formatting
    text = text
      .replace(/<\/?font[^>]*>/gi, '')
      .replace(/\{\\an\d\}/gi, '');
  }

  return text.trim();
}

function parseBlockHeader(blockBytes) {
  const trackInfo = readVintFromBuffer(blockBytes, 0);
  if (!trackInfo) return null;
  const hdrEnd = trackInfo.length + 3;
  if (hdrEnd > blockBytes.length) return null;

  // Relative timestamp is a big-endian signed 16-bit integer
  let relTs = (blockBytes[trackInfo.length] << 8) | blockBytes[trackInfo.length + 1];
  if (relTs >= 0x8000) relTs -= 0x10000;

  return {
    trackNumber: trackInfo.value,
    relTs,
    payload: blockBytes.subarray(hdrEnd)
  };
}

self.addEventListener('message', async (event) => {
  const { file, streamInfo } = event.data || {};
  if (!file || !streamInfo || !streamInfo.tracks || streamInfo.tracks.length === 0) {
    self.postMessage({ type: 'done' });
    return;
  }

  const trackMap = new Map();
  const pendingBatches = new Map();
  for (const t of streamInfo.tracks) {
    trackMap.set(t.trackNumber, t);
    pendingBatches.set(t.trackNumber, []);
  }

  const scaleToSec = (streamInfo.timestampScale || 1000000) / 1e9;
  const reader = new SmartFileReader(file, streamInfo.firstClusterOffset, streamInfo.segmentLimit);

  const flushTrack = (trackNumber) => {
    const cues = pendingBatches.get(trackNumber);
    if (cues && cues.length > 0) {
      self.postMessage({ type: 'cues', trackNumber, cues });
      pendingBatches.set(trackNumber, []);
    }
  };

  const flushAll = () => {
    for (const trackNumber of pendingBatches.keys()) {
      flushTrack(trackNumber);
    }
  };

  try {
    while (reader.pos < reader.limit) {
      const id = await reader.readEbmlId();
      if (id === null) break;
      const size = await reader.readEbmlSize();
      if (size === null) break;

      // Only enter Cluster elements (0x1F43B675); skip everything else (SeekHead, Cues, Attachments, etc.)
      if (id !== 0x1f43b675) {
        if (size < 0) break;
        reader.skip(size);
        continue;
      }

      const clusterEnd = size < 0 ? reader.limit : Math.min(reader.limit, reader.pos + size);
      let clusterTimestamp = 0;

      while (reader.pos < clusterEnd) {
        const subIdPos = reader.pos;
        const subId = await reader.readEbmlId();
        if (subId === null) break;

        // Handle unknown-size Cluster termination when next top-level Segment child begins
        if (size < 0 && (
          subId === 0x1f43b675 ||
          subId === 0x1c53bb6b ||
          subId === 0x1254c367 ||
          subId === 0x1941a469 ||
          subId === 0x1654ae6b ||
          subId === 0x1549a966
        )) {
          reader.pos = subIdPos;
          break;
        }

        const subSize = await reader.readEbmlSize();
        if (subSize === null) break;
        if (subSize < 0) break;

        if (subId === 0xe7) {
          // Cluster Timestamp
          clusterTimestamp = await reader.readUintBE(subSize);
        } else if (subId === 0xa3) {
          // SimpleBlock — peek track number in first 4 bytes to skip video/audio frames instantly
          const peekLen = Math.min(4, subSize);
          const peek = await reader.readBytes(peekLen);
          if (!peek) break;
          const tInfo = readVintFromBuffer(peek, 0);
          const track = tInfo ? trackMap.get(tInfo.value) : null;

          if (!track || subSize > 1024 * 1024) {
            reader.skip(subSize - peekLen);
          } else {
            const rest = await reader.readBytes(subSize - peekLen);
            if (!rest) break;
            const full = new Uint8Array(subSize);
            full.set(peek, 0);
            full.set(rest, peekLen);

            const parsed = parseBlockHeader(full);
            if (parsed) {
              const text = formatMkvSubtitleText(textDecoder.decode(parsed.payload), track.codec);
              if (text) {
                const start = Math.max(0, (clusterTimestamp + parsed.relTs) * scaleToSec);
                const durSec = track.defaultDurationNs > 0 ? track.defaultDurationNs / 1e9 : 4.0;
                const batch = pendingBatches.get(track.trackNumber);
                batch.push({ start, end: start + durSec, text });
                if (batch.length >= BATCH_FLUSH_SIZE) flushTrack(track.trackNumber);
              }
            }
          }
        } else if (subId === 0xa0) {
          // BlockGroup (standard Matroska container for subtitle cues with explicit BlockDuration)
          const groupEnd = Math.min(clusterEnd, reader.pos + subSize);
          let blockParsed = null;
          let blockDuration = 0;

          while (reader.pos < groupEnd) {
            const gId = await reader.readEbmlId();
            if (gId === null) break;
            const gSize = await reader.readEbmlSize();
            if (gSize === null || gSize < 0) break;

            if (gId === 0xa1) {
              // Block
              const peekLen = Math.min(4, gSize);
              const peek = await reader.readBytes(peekLen);
              if (!peek) break;
              const tInfo = readVintFromBuffer(peek, 0);
              const track = tInfo ? trackMap.get(tInfo.value) : null;

              if (!track || gSize > 1024 * 1024) {
                reader.skip(gSize - peekLen);
                // Not a subtitle track — skip the rest of this BlockGroup immediately
                reader.pos = groupEnd;
                break;
              } else {
                const rest = await reader.readBytes(gSize - peekLen);
                if (!rest) break;
                const full = new Uint8Array(gSize);
                full.set(peek, 0);
                full.set(rest, peekLen);
                blockParsed = { track, parsed: parseBlockHeader(full) };
              }
            } else if (gId === 0x9b) {
              // BlockDuration
              blockDuration = await reader.readUintBE(gSize);
            } else {
              reader.skip(gSize);
            }
          }

          if (blockParsed && blockParsed.parsed) {
            const { track, parsed } = blockParsed;
            const text = formatMkvSubtitleText(textDecoder.decode(parsed.payload), track.codec);
            if (text) {
              const start = Math.max(0, (clusterTimestamp + parsed.relTs) * scaleToSec);
              const durSec = blockDuration > 0
                ? blockDuration * scaleToSec
                : (track.defaultDurationNs > 0 ? track.defaultDurationNs / 1e9 : 4.0);
              const batch = pendingBatches.get(track.trackNumber);
              batch.push({ start, end: start + Math.max(0.25, durSec), text });
              if (batch.length >= BATCH_FLUSH_SIZE) flushTrack(track.trackNumber);
            }
          }
        } else {
          reader.skip(subSize);
        }
      }
    }
  } catch {
    // Graceful finish on truncated or non-standard MKV streams
  }

  flushAll();
  self.postMessage({ type: 'done' });
});
