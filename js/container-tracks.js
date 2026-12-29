/**
 * Lightweight Client-Side Container Track & Embedded Subtitle Extractor
 *
 * Extracts:
 * 1. Audio track language/name metadata from MP4/M4V/MOV (ISOBMFF) & MKV/WebM (EBML)
 *    so audio switching shows human-readable languages (English, Spanish, French, etc.)
 *    even when the browser omits track.language and only exposes "Stereo".
 * 2. Embedded subtitle tracks:
 *    - MP4 / M4V / MOV:
 *      - Soft text: tx3g (mov_text), text, wvtt, stpp/sbtt (TTML), utf8
 *      - Closed captions: c608 / clcp (CEA-608)
 *      - DVD VobSub bitmaps: mp4s / subp (rendered on-demand on transparent <canvas>)
 *      - Decodes both ISO 639-2 packed language tags and QuickTime Mac language codes
 *      - Filters QuickTime chapter tracks (tref -> chap) and applies edts/elst sync offset
 *      - Lazy on-demand sample reading so opening a 10+ track .m4v takes < 20 ms!
 *    - MKV / WebM: S_TEXT/UTF8 (SRT), S_TEXT/ASS, S_TEXT/SSA, S_TEXT/WEBVTT via
 *      non-blocking Web Worker cue streaming with smart-skip over video/audio frames.
 */

import { parseVobSubConfig } from './vobsub.js';
import { decodeCea608Samples } from './cea608.js';

const textDecoder = new TextDecoder('utf-8', { fatal: false });
const asciiDecoder = new TextDecoder('latin1');

// QuickTime Macintosh Language Codes (mdhd.language < 0x0400 in .m4v / .mov files)
const QT_MAC_LANGUAGE_CODES = {
  0: 'en', 1: 'fr', 2: 'de', 3: 'it', 4: 'nl', 5: 'sv', 6: 'es', 7: 'da',
  8: 'pt', 9: 'no', 10: 'he', 11: 'ja', 12: 'ar', 13: 'fi', 14: 'el', 15: 'is',
  16: 'mt', 17: 'tr', 18: 'hr', 19: 'zh-Hant', 20: 'ur', 21: 'hi', 22: 'th',
  23: 'ko', 24: 'lt', 25: 'pl', 26: 'hu', 27: 'et', 28: 'lv', 30: 'fo', 31: 'fa',
  32: 'ru', 33: 'zh-Hans', 34: 'nl', 35: 'ga', 36: 'sq', 37: 'ro', 38: 'cs',
  39: 'sk', 40: 'sl', 42: 'sr', 43: 'mk', 44: 'bg', 45: 'uk', 46: 'be', 47: 'uz',
  48: 'kk', 49: 'az', 51: 'hy', 52: 'ka', 53: 'ro', 68: 'vi', 81: 'id', 82: 'tl',
  83: 'ms', 129: 'eu', 130: 'ca', 131: 'la', 140: 'gl'
};

const MP4_SUBTITLE_HANDLERS = new Set(['sbtl', 'text', 'subt', 'subp', 'clcp', 'tx3g']);
const MP4_TEXT_CODECS = new Set(['tx3g', 'text', 'wvtt', 'stpp', 'sbtt', 'utf8']);
const MP4_CC_CODECS = new Set(['c608', 'c708']);
const MP4_VOBSUB_CODECS = new Set(['mp4s', 'subp']);

/* ==========================================================================
   Shared Helpers
   ========================================================================== */

function readFourCC(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function decodeMp4Language(packed) {
  // QuickTime Mac language codes (< 0x0400)
  if (packed < 0x0400) {
    return QT_MAC_LANGUAGE_CODES[packed] || '';
  }
  // ISO 639-2/T packed 3 × 5-bit characters
  const c1 = ((packed >> 10) & 0x1f) + 0x60;
  const c2 = ((packed >> 5) & 0x1f) + 0x60;
  const c3 = (packed & 0x1f) + 0x60;
  if (c1 >= 0x61 && c1 <= 0x7a && c2 >= 0x61 && c2 <= 0x7a && c3 >= 0x61 && c3 <= 0x7a) {
    const code = String.fromCharCode(c1, c2, c3);
    return code === 'und' ? '' : code;
  }
  return '';
}

function cleanNullTerminatedString(bytes) {
  if (!bytes || bytes.length === 0) return '';
  // QuickTime MOV/M4V hdlr names are frequently Pascal strings (byte 0 = byte length)
  if (bytes[0] > 0 && (bytes[0] === bytes.length - 1 || (bytes[0] < 0x20 && bytes[0] < bytes.length))) {
    const pascal = textDecoder.decode(bytes.subarray(1, 1 + bytes[0])).replace(/\0+$/g, '').trim();
    if (pascal) return pascal;
  }
  let end = bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) {
      end = i;
      break;
    }
  }
  return textDecoder.decode(bytes.subarray(0, end)).trim();
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

/* ==========================================================================
   MP4 / M4V / MOV (ISOBMFF) Parser
   ========================================================================== */

const MP4_TOP_TYPES = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot', 'pdin', 'meta']);

function iterBoxes(bytes, start, end) {
  const boxes = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = start;

  while (pos + 8 <= end) {
    let size = view.getUint32(pos);
    const type = readFourCC(bytes, pos + 4);
    let headerSize = 8;

    if (size === 1) {
      if (pos + 16 > end) break;
      size = Number(view.getBigUint64(pos + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }

    if (size < headerSize || pos + size > end) break;
    boxes.push({ type, start: pos, dataStart: pos + headerSize, end: pos + size });
    pos += size;
  }
  return boxes;
}

function findChildBox(bytes, start, end, targetType) {
  const boxes = iterBoxes(bytes, start, end);
  return boxes.find((b) => b.type === targetType) || null;
}

async function locateMp4Moov(file) {
  let pos = 0;
  const maxBoxes = 512;

  for (let i = 0; i < maxBoxes && pos + 8 <= file.size; i++) {
    const headBuf = await file.slice(pos, Math.min(pos + 16, file.size)).arrayBuffer();
    if (headBuf.byteLength < 8) break;
    const headBytes = new Uint8Array(headBuf);
    const view = new DataView(headBuf);

    let size = view.getUint32(0);
    const type = readFourCC(headBytes, 4);
    let headerSize = 8;

    if (i === 0 && !MP4_TOP_TYPES.has(type)) {
      return null;
    }

    if (size === 1) {
      if (headBuf.byteLength < 16) break;
      size = Number(view.getBigUint64(8));
      headerSize = 16;
    } else if (size === 0) {
      size = file.size - pos;
    }

    if (size < headerSize || pos + size > file.size) break;

    if (type === 'moov') {
      // Safety cap at 64 MB for pathological files
      if (size > 64 * 1024 * 1024) return null;
      const moovBuf = await file.slice(pos + headerSize, pos + size).arrayBuffer();
      return new Uint8Array(moovBuf);
    }

    pos += size;
  }

  return null;
}

/**
 * Extract DecoderSpecificInfo (tag 0x05) bytes from an `mp4s` sample entry's `esds` box.
 */
function extractEsdsDecoderConfig(bytes, entryStart, entryEnd) {
  // SampleEntry header: 8B box header + 6B reserved + 2B data_reference_index = 16B
  if (entryStart + 16 >= entryEnd) return null;
  let esds = findChildBox(bytes, entryStart + 16, entryEnd, 'esds');
  if (!esds) {
    // Fallback scan for 'esds' FourCC inside non-standard QuickTime sample entries
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let p = entryStart + 16; p + 12 <= entryEnd; p++) {
      if (bytes[p] === 0x65 && bytes[p + 1] === 0x73 && bytes[p + 2] === 0x64 && bytes[p + 3] === 0x73 && p >= 4) {
        const sz = view.getUint32(p - 4);
        if (sz >= 12 && (p - 4) + sz <= entryEnd) {
          esds = { type: 'esds', start: p - 4, dataStart: p + 4, end: (p - 4) + sz };
          break;
        }
      }
    }
  }
  if (!esds || esds.dataStart + 4 >= esds.end) return null;

  // Walk MPEG-4 ES_Descriptor hierarchy inside esds (skipping 4-byte version+flags)
  const readDescrSize = (pos, limit) => {
    let size = 0;
    let count = 0;
    while (pos < limit && count < 4) {
      const b = bytes[pos++];
      size = (size << 7) | (b & 0x7f);
      count++;
      if ((b & 0x80) === 0) break;
    }
    return { size, nextPos: pos };
  };

  let pos = esds.dataStart + 4;
  const end = esds.end;

  while (pos + 2 <= end) {
    const tag = bytes[pos++];
    const { size, nextPos } = readDescrSize(pos, end);
    pos = nextPos;
    if (size < 0 || pos + size > end) break;

    if (tag === 0x03) {
      // ES_Descriptor: 2B ES_ID + 1B flags (+ optional fields)
      if (pos + 3 > end) break;
      const flags = bytes[pos + 2];
      pos += 3;
      if (flags & 0x80) pos += 2; // streamDependenceFlag
      if (flags & 0x40) pos += 1 + (bytes[pos] || 0); // URL_Flag
      if (flags & 0x20) pos += 2; // OCRstreamFlag
    } else if (tag === 0x04) {
      // DecoderConfigDescriptor: 13-byte fixed header before child descriptors
      pos += 13;
    } else if (tag === 0x05) {
      // DecoderSpecificInfo — contains 64-byte YCrCb palette or ASCII .idx header!
      return bytes.subarray(pos, pos + size);
    } else {
      pos += size;
    }
  }

  return null;
}

/**
 * Parse track ID and display width/height from `tkhd`.
 */
function parseMp4Tkhd(bytes, tkhd) {
  const result = { trackId: 0, width: 0, height: 0, enabled: false };
  if (!tkhd || tkhd.dataStart + 84 > tkhd.end) return result;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(tkhd.dataStart);
  const flags =
    (bytes[tkhd.dataStart + 1] << 16) |
    (bytes[tkhd.dataStart + 2] << 8) |
    bytes[tkhd.dataStart + 3];
  result.enabled = (flags & 0x01) !== 0;

  if (version === 1 && tkhd.dataStart + 96 <= tkhd.end) {
    result.trackId = view.getUint32(tkhd.dataStart + 20);
    result.width = view.getUint32(tkhd.dataStart + 88) >>> 16;
    result.height = view.getUint32(tkhd.dataStart + 92) >>> 16;
  } else if (tkhd.dataStart + 84 <= tkhd.end) {
    result.trackId = view.getUint32(tkhd.dataStart + 12);
    result.width = view.getUint32(tkhd.dataStart + 76) >>> 16;
    result.height = view.getUint32(tkhd.dataStart + 80) >>> 16;
  }
  return result;
}

/**
 * Parse initial edit list (`edts -> elst`) media timing offset in seconds.
 */
function parseMp4EditOffset(bytes, trakBox, movieTimescale, trackTimescale) {
  const edts = findChildBox(bytes, trakBox.dataStart, trakBox.end, 'edts');
  if (!edts) return 0;
  const elst = findChildBox(bytes, edts.dataStart, edts.end, 'elst');
  if (!elst || elst.dataStart + 8 > elst.end) return 0;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(elst.dataStart);
  const entryCount = view.getUint32(elst.dataStart + 4);
  if (entryCount === 0) return 0;

  let segDur = 0;
  let mediaTime = 0;
  if (version === 1 && elst.dataStart + 28 <= elst.end) {
    segDur = Number(view.getBigUint64(elst.dataStart + 8));
    mediaTime = Number(view.getBigInt64(elst.dataStart + 16));
  } else if (elst.dataStart + 20 <= elst.end) {
    segDur = view.getUint32(elst.dataStart + 8);
    mediaTime = view.getInt32(elst.dataStart + 12);
  } else {
    return 0;
  }

  // Empty edit at start of track delays track start by segDur / movieTimescale
  if (mediaTime === -1 && movieTimescale > 0) {
    return segDur / movieTimescale;
  }
  // Positive mediaTime trims initial track ticks
  if (mediaTime > 0 && trackTimescale > 0) {
    return -(mediaTime / trackTimescale);
  }
  return 0;
}

/**
 * Parse sample table (`stbl`) for any supported MP4/M4V subtitle codec.
 */
function parseMp4StblSamples(moovBytes, stbl, timescale, editOffsetSec) {
  const view = new DataView(moovBytes.buffer, moovBytes.byteOffset, moovBytes.byteLength);

  const stsd = findChildBox(moovBytes, stbl.dataStart, stbl.end, 'stsd');
  const stts = findChildBox(moovBytes, stbl.dataStart, stbl.end, 'stts');
  const stsz = findChildBox(moovBytes, stbl.dataStart, stbl.end, 'stsz');
  const stsc = findChildBox(moovBytes, stbl.dataStart, stbl.end, 'stsc');
  const stco = findChildBox(moovBytes, stbl.dataStart, stbl.end, 'stco');
  const co64 = findChildBox(moovBytes, stbl.dataStart, stbl.end, 'co64');

  if (!stsd || !stts || !stsz || !stsc || (!stco && !co64) || !timescale) {
    return { codec: '', esdsConfig: null, samples: [] };
  }

  // Inspect sample entries in stsd (usually 1 entry, iterate in case of multiple)
  let codec = '';
  let esdsConfig = null;
  const stsdEntries = stsd.dataStart + 8 < stsd.end
    ? iterBoxes(moovBytes, stsd.dataStart + 8, stsd.end)
    : [];

  for (const entry of stsdEntries) {
    const t = entry.type;
    if (MP4_TEXT_CODECS.has(t) || MP4_CC_CODECS.has(t) || MP4_VOBSUB_CODECS.has(t)) {
      codec = t;
      if (MP4_VOBSUB_CODECS.has(t)) {
        esdsConfig = extractEsdsDecoderConfig(moovBytes, entry.start, entry.end);
      }
      break;
    }
    if (!codec) codec = t;
  }

  const isSupported = MP4_TEXT_CODECS.has(codec) || MP4_CC_CODECS.has(codec) || MP4_VOBSUB_CODECS.has(codec);
  if (!isSupported) {
    return { codec, esdsConfig: null, samples: [] };
  }

  // stsz: sample sizes
  const defaultSize = view.getUint32(stsz.dataStart + 4);
  const sampleCount = view.getUint32(stsz.dataStart + 8);
  if (sampleCount === 0 || sampleCount > 1000000) {
    return { codec, esdsConfig, samples: [] };
  }

  const sizes = new Uint32Array(sampleCount);
  if (defaultSize > 0) {
    sizes.fill(defaultSize);
  } else {
    let p = stsz.dataStart + 12;
    for (let i = 0; i < sampleCount && p + 4 <= stsz.end; i++, p += 4) {
      sizes[i] = view.getUint32(p);
    }
  }

  // stts: sample durations -> start/end times
  const sttsEntryCount = view.getUint32(stts.dataStart + 4);
  const starts = new Float64Array(sampleCount);
  const ends = new Float64Array(sampleCount);
  let sampleIdx = 0;
  let currentTicks = 0;
  let pStts = stts.dataStart + 8;

  for (let i = 0; i < sttsEntryCount && pStts + 8 <= stts.end; i++, pStts += 8) {
    const count = view.getUint32(pStts);
    const delta = view.getUint32(pStts + 4);
    for (let j = 0; j < count && sampleIdx < sampleCount; j++, sampleIdx++) {
      starts[sampleIdx] = Math.max(0, (currentTicks / timescale) + editOffsetSec);
      currentTicks += delta;
      ends[sampleIdx] = Math.max(0, (currentTicks / timescale) + editOffsetSec);
    }
  }

  // stco / co64: chunk offsets
  const chunkOffsets = [];
  if (co64) {
    const chunkCount = view.getUint32(co64.dataStart + 4);
    let p = co64.dataStart + 8;
    for (let i = 0; i < chunkCount && p + 8 <= co64.end; i++, p += 8) {
      chunkOffsets.push(Number(view.getBigUint64(p)));
    }
  } else if (stco) {
    const chunkCount = view.getUint32(stco.dataStart + 4);
    let p = stco.dataStart + 8;
    for (let i = 0; i < chunkCount && p + 4 <= stco.end; i++, p += 4) {
      chunkOffsets.push(view.getUint32(p));
    }
  }

  // stsc: sample-to-chunk mapping (O(N) linear scan)
  const stscEntryCount = view.getUint32(stsc.dataStart + 4);
  const stscEntries = [];
  let pStsc = stsc.dataStart + 8;
  for (let i = 0; i < stscEntryCount && pStsc + 12 <= stsc.end; i++, pStsc += 12) {
    stscEntries.push({
      firstChunk: view.getUint32(pStsc),
      samplesPerChunk: view.getUint32(pStsc + 4)
    });
  }

  const minUsefulSize = (codec === 'tx3g' || codec === 'text') ? 3 : 4;
  const samples = [];
  let sIdx = 0;
  let stscPtr = 0;

  for (let chunkIndex = 0; chunkIndex < chunkOffsets.length && sIdx < sampleCount; chunkIndex++) {
    const chunkNum = chunkIndex + 1;
    while (stscPtr + 1 < stscEntries.length && chunkNum >= stscEntries[stscPtr + 1].firstChunk) {
      stscPtr++;
    }
    const samplesInChunk = stscEntries[stscPtr] ? stscEntries[stscPtr].samplesPerChunk : 0;

    let offset = chunkOffsets[chunkIndex];
    for (let k = 0; k < samplesInChunk && sIdx < sampleCount; k++, sIdx++) {
      const sz = sizes[sIdx];
      if (sz >= minUsefulSize) {
        samples.push({
          offset,
          size: sz,
          start: starts[sIdx],
          end: ends[sIdx]
        });
      }
      offset += sz;
    }
  }

  return { codec, esdsConfig, samples };
}

function decodeMp4TextSample(bytes, codec) {
  if (!bytes || bytes.length < 2) return '';

  if (codec === 'tx3g' || codec === 'text') {
    const textLen = (bytes[0] << 8) | bytes[1];
    if (textLen <= 0 || 2 + textLen > bytes.length) return '';
    return textDecoder.decode(bytes.subarray(2, 2 + textLen)).replace(/\r\n?/g, '\n').trim();
  }

  if (codec === 'utf8') {
    return textDecoder.decode(bytes).replace(/\0+$/g, '').replace(/\r\n?/g, '\n').trim();
  }

  if (codec === 'wvtt') {
    const boxes = iterBoxes(bytes, 0, bytes.length);
    const parts = [];
    for (const box of boxes) {
      if (box.type === 'vttc') {
        const inner = iterBoxes(bytes, box.dataStart, box.end);
        const payl = inner.find((b) => b.type === 'payl');
        if (payl) {
          parts.push(textDecoder.decode(bytes.subarray(payl.dataStart, payl.end)).trim());
        }
      } else if (box.type === 'payl') {
        parts.push(textDecoder.decode(bytes.subarray(box.dataStart, box.end)).trim());
      }
    }
    return parts.filter(Boolean).join('\n').trim();
  }

  if (codec === 'stpp' || codec === 'sbtt') {
    const xml = textDecoder.decode(bytes);
    const matches = [];
    const pRe = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
    let m;
    while ((m = pRe.exec(xml)) !== null) {
      const cleaned = decodeXmlEntities(
        m[1]
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<[^>]+>/g, '')
      ).trim();
      if (cleaned) matches.push(cleaned);
    }
    if (matches.length > 0) return matches.join('\n');
  }

  return '';
}

/**
 * Lazily read and decode cues for a single MP4/M4V text or CEA-608 subtitle track.
 * Called on-demand only when the user selects that track (zero upfront disk I/O).
 *
 * @param {File} file
 * @param {{ codec: string, samples: Array<{ offset: number, size: number, start: number, end: number }> }} track
 * @returns {Promise<Array<{ start: number, end: number, text: string }>>}
 */
export async function loadMp4SubtitleTrackCues(file, track) {
  const samples = track && track.samples ? track.samples : [];
  if (!file || samples.length === 0) return [];

  // Sort by file offset and coalesce nearby samples into batched reads (max 512 KB per span)
  const sorted = samples.slice().sort((a, b) => a.offset - b.offset);
  const batches = [];
  const MAX_GAP = 32 * 1024;
  const MAX_SPAN = 512 * 1024;

  let currentBatch = { start: sorted[0].offset, end: sorted[0].offset + sorted[0].size, items: [sorted[0]] };
  for (let i = 1; i < sorted.length; i++) {
    const item = sorted[i];
    const itemEnd = item.offset + item.size;
    if (item.offset - currentBatch.end <= MAX_GAP && itemEnd - currentBatch.start <= MAX_SPAN) {
      currentBatch.end = Math.max(currentBatch.end, itemEnd);
      currentBatch.items.push(item);
    } else {
      batches.push(currentBatch);
      currentBatch = { start: item.offset, end: itemEnd, items: [item] };
    }
  }
  batches.push(currentBatch);

  if (MP4_CC_CODECS.has(track.codec)) {
    const rawSamples = [];
    for (const batch of batches) {
      if (batch.start >= file.size) continue;
      const buf = await file.slice(batch.start, Math.min(batch.end, file.size)).arrayBuffer();
      const batchBytes = new Uint8Array(buf);
      for (const item of batch.items) {
        const relStart = item.offset - batch.start;
        const relEnd = relStart + item.size;
        if (relStart < 0 || relEnd > batchBytes.length) continue;
        rawSamples.push({
          start: item.start,
          end: item.end,
          bytes: batchBytes.subarray(relStart, relEnd)
        });
      }
    }
    rawSamples.sort((a, b) => a.start - b.start);
    return decodeCea608Samples(rawSamples);
  }

  const cues = [];
  for (const batch of batches) {
    if (batch.start >= file.size) continue;
    const buf = await file.slice(batch.start, Math.min(batch.end, file.size)).arrayBuffer();
    const batchBytes = new Uint8Array(buf);
    for (const item of batch.items) {
      const relStart = item.offset - batch.start;
      const relEnd = relStart + item.size;
      if (relStart < 0 || relEnd > batchBytes.length) continue;
      const text = decodeMp4TextSample(batchBytes.subarray(relStart, relEnd), track.codec);
      if (text) {
        const end = item.end > item.start ? item.end : item.start + 3;
        cues.push({ start: item.start, end, text });
      }
    }
  }

  cues.sort((a, b) => a.start - b.start);
  return cues;
}

async function inspectMp4Container(file) {
  const moovBytes = await locateMp4Moov(file);
  if (!moovBytes) return null;

  const view = new DataView(moovBytes.buffer, moovBytes.byteOffset, moovBytes.byteLength);
  const topBoxes = iterBoxes(moovBytes, 0, moovBytes.length);

  // Read movie timescale from mvhd (for edts/elst calculations)
  let movieTimescale = 1000;
  const mvhd = topBoxes.find((b) => b.type === 'mvhd');
  if (mvhd && mvhd.dataStart + 16 <= mvhd.end) {
    const version = view.getUint8(mvhd.dataStart);
    movieTimescale = version === 1 && mvhd.dataStart + 24 <= mvhd.end
      ? view.getUint32(mvhd.dataStart + 20)
      : view.getUint32(mvhd.dataStart + 12);
  }

  // First pass: collect QuickTime chapter track IDs referenced via tref -> chap
  // so chapter tracks aren't misclassified as subtitles.
  const chapterTrackIds = new Set();
  for (const box of topBoxes) {
    if (box.type !== 'trak') continue;
    const tref = findChildBox(moovBytes, box.dataStart, box.end, 'tref');
    if (!tref) continue;
    const chap = findChildBox(moovBytes, tref.dataStart, tref.end, 'chap');
    if (!chap) continue;
    for (let p = chap.dataStart; p + 4 <= chap.end; p += 4) {
      chapterTrackIds.add(view.getUint32(p));
    }
  }

  const audioTracks = [];
  const subtitleTracks = [];
  const unsupportedSubtitleTracks = [];
  let videoFrameDuration = 0;

  for (const box of topBoxes) {
    if (box.type !== 'trak') continue;

    const tkhd = findChildBox(moovBytes, box.dataStart, box.end, 'tkhd');
    const tkhdInfo = parseMp4Tkhd(moovBytes, tkhd);

    const mdia = findChildBox(moovBytes, box.dataStart, box.end, 'mdia');
    if (!mdia) continue;

    const mdhd = findChildBox(moovBytes, mdia.dataStart, mdia.end, 'mdhd');
    const hdlr = findChildBox(moovBytes, mdia.dataStart, mdia.end, 'hdlr');
    const elng = findChildBox(moovBytes, mdia.dataStart, mdia.end, 'elng');
    const udta = findChildBox(moovBytes, box.dataStart, box.end, 'udta');
    if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;

    const handlerType = readFourCC(moovBytes, hdlr.dataStart + 8);
    let label = hdlr.dataStart + 24 < hdlr.end
      ? cleanNullTerminatedString(moovBytes.subarray(hdlr.dataStart + 24, hdlr.end))
      : '';

    if (udta) {
      const nameBox = findChildBox(moovBytes, udta.dataStart, udta.end, 'name');
      if (nameBox) {
        const udtaName = cleanNullTerminatedString(moovBytes.subarray(nameBox.dataStart, nameBox.end));
        if (udtaName) label = udtaName;
      }
    }

    let timescale = 0;
    let language = '';
    if (mdhd && mdhd.dataStart + 22 <= mdhd.end) {
      const version = view.getUint8(mdhd.dataStart);
      if (version === 1 && mdhd.dataStart + 34 <= mdhd.end) {
        timescale = view.getUint32(mdhd.dataStart + 20);
        language = decodeMp4Language(view.getUint16(mdhd.dataStart + 32));
      } else {
        timescale = view.getUint32(mdhd.dataStart + 12);
        language = decodeMp4Language(view.getUint16(mdhd.dataStart + 20));
      }
    }

    if (elng && elng.dataStart + 4 < elng.end) {
      const extLang = cleanNullTerminatedString(moovBytes.subarray(elng.dataStart + 4, elng.end));
      if (extLang) language = extLang;
    }

    if (handlerType === 'vide' && !videoFrameDuration && timescale > 0) {
      const minf = findChildBox(moovBytes, mdia.dataStart, mdia.end, 'minf');
      const stbl = minf ? findChildBox(moovBytes, minf.dataStart, minf.end, 'stbl') : null;
      const stts = stbl ? findChildBox(moovBytes, stbl.dataStart, stbl.end, 'stts') : null;
      if (stts && stts.dataStart + 16 <= stts.end) {
        const entryCount = view.getUint32(stts.dataStart + 4);
        let totalSamples = 0;
        let totalTicks = 0;
        let p = stts.dataStart + 8;
        for (let i = 0; i < entryCount && p + 8 <= stts.end; i++, p += 8) {
          const count = view.getUint32(p);
          const delta = view.getUint32(p + 4);
          if (count > 0 && delta > 0) {
            totalSamples += count;
            totalTicks += count * delta;
          }
        }
        if (totalSamples > 0 && totalTicks > 0) {
          const avgDur = (totalTicks / totalSamples) / timescale;
          if (avgDur >= 1 / 120 && avgDur <= 1 / 8) {
            videoFrameDuration = avgDur;
          }
        }
      }
    } else if (handlerType === 'soun') {
      audioTracks.push({ language, label });
    } else if (MP4_SUBTITLE_HANDLERS.has(handlerType)) {
      // Skip QuickTime chapter tracks referenced by video's tref -> chap
      if (tkhdInfo.trackId && chapterTrackIds.has(tkhdInfo.trackId)) {
        continue;
      }

      const minf = findChildBox(moovBytes, mdia.dataStart, mdia.end, 'minf');
      const stbl = minf ? findChildBox(moovBytes, minf.dataStart, minf.end, 'stbl') : null;
      if (!stbl) continue;

      const editOffsetSec = parseMp4EditOffset(moovBytes, box, movieTimescale, timescale);
      const { codec, esdsConfig, samples } = parseMp4StblSamples(moovBytes, stbl, timescale, editOffsetSec);

      if (MP4_VOBSUB_CODECS.has(codec)) {
        const vobCfg = parseVobSubConfig(esdsConfig);
        subtitleTracks.push({
          id: `mp4-sub-${subtitleTracks.length}`,
          mode: 'bitmap',
          language,
          label,
          codec,
          isDefault: false,
          samples,
          palette: vobCfg.palette,
          frameWidth: vobCfg.frameWidth || tkhdInfo.width || 720,
          frameHeight: vobCfg.frameHeight || tkhdInfo.height || 480
        });
      } else if (MP4_TEXT_CODECS.has(codec) || MP4_CC_CODECS.has(codec)) {
        subtitleTracks.push({
          id: `mp4-sub-${subtitleTracks.length}`,
          mode: 'lazy-text',
          language,
          label,
          codec,
          isDefault: false,
          samples,
          cues: null // Decoded lazily on first activation via loadMp4SubtitleTrackCues()
        });
      } else if (codec) {
        unsupportedSubtitleTracks.push({ language, label, codec });
      }
    }
  }

  return {
    container: 'mp4',
    videoFrameDuration,
    audioTracks,
    subtitleTracks,
    unsupportedSubtitleTracks,
    mkvStreamInfo: null
  };
}

/* ==========================================================================
   MKV / WebM (Matroska / EBML) Header Parser
   ========================================================================== */

function readEbmlId(bytes, offset, limit) {
  if (offset >= limit) return null;
  const first = bytes[offset];
  if (first === 0) return null;

  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 4 || offset + len > limit) return null;

  let id = 0;
  for (let i = 0; i < len; i++) {
    id = (id * 256) + bytes[offset + i];
  }
  return { id, length: len };
}

function readEbmlSize(bytes, offset, limit) {
  if (offset >= limit) return null;
  const first = bytes[offset];
  if (first === 0) return null;

  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 8 || offset + len > limit) return null;

  let value = first & (mask - 1);
  let allOnes = value === (mask - 1);
  for (let i = 1; i < len; i++) {
    const b = bytes[offset + i];
    if (b !== 0xff) allOnes = false;
    value = (value * 256) + b;
  }
  return { size: allOnes ? -1 : value, length: len };
}

function readUintBE(bytes, start, length) {
  let val = 0;
  for (let i = 0; i < length; i++) {
    val = (val * 256) + bytes[start + i];
  }
  return val;
}

function parseEbmlInfo(bytes, start, end) {
  let timestampScale = 1000000;
  let pos = start;
  while (pos < end) {
    const idInfo = readEbmlId(bytes, pos, end);
    if (!idInfo) break;
    const sizeInfo = readEbmlSize(bytes, pos + idInfo.length, end);
    if (!sizeInfo || sizeInfo.size < 0) break;
    const dataStart = pos + idInfo.length + sizeInfo.length;
    const dataEnd = dataStart + sizeInfo.size;
    if (dataEnd > end) break;

    if (idInfo.id === 0x2ad7b1) {
      timestampScale = readUintBE(bytes, dataStart, sizeInfo.size) || 1000000;
    }
    pos = dataEnd;
  }
  return { timestampScale };
}

function parseEbmlTrackEntry(bytes, start, end) {
  const entry = {
    trackNumber: 0,
    trackType: 0,
    codecId: '',
    language: '',
    languageIetf: '',
    name: '',
    defaultDuration: 0,
    flagDefault: true,
    flagForced: false
  };

  let pos = start;
  while (pos < end) {
    const idInfo = readEbmlId(bytes, pos, end);
    if (!idInfo) break;
    const sizeInfo = readEbmlSize(bytes, pos + idInfo.length, end);
    if (!sizeInfo || sizeInfo.size < 0) break;
    const dataStart = pos + idInfo.length + sizeInfo.length;
    const dataEnd = dataStart + sizeInfo.size;
    if (dataEnd > end) break;

    switch (idInfo.id) {
      case 0xd7: // TrackNumber
        entry.trackNumber = readUintBE(bytes, dataStart, sizeInfo.size);
        break;
      case 0x83: // TrackType (1=video, 2=audio, 17=subtitle)
        entry.trackType = readUintBE(bytes, dataStart, sizeInfo.size);
        break;
      case 0x86: // CodecID
        entry.codecId = asciiDecoder.decode(bytes.subarray(dataStart, dataEnd)).replace(/\0+$/g, '').trim();
        break;
      case 0x22b59c: // Language (ISO 639-2)
        entry.language = asciiDecoder.decode(bytes.subarray(dataStart, dataEnd)).replace(/\0+$/g, '').trim();
        break;
      case 0x22b59d: // LanguageIETF (BCP-47)
        entry.languageIetf = asciiDecoder.decode(bytes.subarray(dataStart, dataEnd)).replace(/\0+$/g, '').trim();
        break;
      case 0x536e: // Name
        entry.name = textDecoder.decode(bytes.subarray(dataStart, dataEnd)).replace(/\0+$/g, '').trim();
        break;
      case 0x23e383: // DefaultDuration (ns)
        entry.defaultDuration = readUintBE(bytes, dataStart, sizeInfo.size);
        break;
      case 0x88: // FlagDefault
        entry.flagDefault = readUintBE(bytes, dataStart, sizeInfo.size) !== 0;
        break;
      case 0x55aa: // FlagForced
        entry.flagForced = readUintBE(bytes, dataStart, sizeInfo.size) !== 0;
        break;
      default:
        break;
    }

    pos = dataEnd;
  }

  return entry;
}

function parseEbmlTracks(bytes, start, end) {
  const entries = [];
  let pos = start;
  while (pos < end) {
    const idInfo = readEbmlId(bytes, pos, end);
    if (!idInfo) break;
    const sizeInfo = readEbmlSize(bytes, pos + idInfo.length, end);
    if (!sizeInfo || sizeInfo.size < 0) break;
    const dataStart = pos + idInfo.length + sizeInfo.length;
    const dataEnd = dataStart + sizeInfo.size;
    if (dataEnd > end) break;

    if (idInfo.id === 0xae) {
      entries.push(parseEbmlTrackEntry(bytes, dataStart, dataEnd));
    }
    pos = dataEnd;
  }
  return entries;
}

function parseEbmlSeekHead(bytes, start, end) {
  const seeks = new Map();
  let pos = start;
  while (pos < end) {
    const idInfo = readEbmlId(bytes, pos, end);
    if (!idInfo) break;
    const sizeInfo = readEbmlSize(bytes, pos + idInfo.length, end);
    if (!sizeInfo || sizeInfo.size < 0) break;
    const dataStart = pos + idInfo.length + sizeInfo.length;
    const dataEnd = dataStart + sizeInfo.size;
    if (dataEnd > end) break;

    if (idInfo.id === 0x4dbb) {
      let seekId = 0;
      let seekPos = -1;
      let p = dataStart;
      while (p < dataEnd) {
        const subId = readEbmlId(bytes, p, dataEnd);
        if (!subId) break;
        const subSz = readEbmlSize(bytes, p + subId.length, dataEnd);
        if (!subSz || subSz.size < 0) break;
        const sd = p + subId.length + subSz.length;
        const se = sd + subSz.size;
        if (se > dataEnd) break;
        if (subId.id === 0x53ab) seekId = readUintBE(bytes, sd, subSz.size);
        else if (subId.id === 0x53ac) seekPos = readUintBE(bytes, sd, subSz.size);
        p = se;
      }
      if (seekId && seekPos >= 0 && !seeks.has(seekId)) {
        seeks.set(seekId, seekPos);
      }
    }
    pos = dataEnd;
  }
  return seeks;
}

async function readEbmlElementAt(file, fileOffset) {
  if (fileOffset < 0 || fileOffset + 12 > file.size) return null;
  const headBuf = await file.slice(fileOffset, Math.min(fileOffset + 16, file.size)).arrayBuffer();
  const headBytes = new Uint8Array(headBuf);
  const idInfo = readEbmlId(headBytes, 0, headBytes.length);
  if (!idInfo) return null;
  const sizeInfo = readEbmlSize(headBytes, idInfo.length, headBytes.length);
  if (!sizeInfo || sizeInfo.size < 0 || sizeInfo.size > 16 * 1024 * 1024) return null;

  const dataStart = fileOffset + idInfo.length + sizeInfo.length;
  const dataBuf = await file.slice(dataStart, Math.min(dataStart + sizeInfo.size, file.size)).arrayBuffer();
  return { id: idInfo.id, bytes: new Uint8Array(dataBuf) };
}

async function inspectMkvContainer(file) {
  const headLen = Math.min(512 * 1024, file.size);
  const headBuf = await file.slice(0, headLen).arrayBuffer();
  const bytes = new Uint8Array(headBuf);

  if (bytes.length < 16 || bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) {
    return null;
  }

  // Skip EBML header element
  const ebmlId = readEbmlId(bytes, 0, bytes.length);
  const ebmlSize = readEbmlSize(bytes, ebmlId.length, bytes.length);
  if (!ebmlSize || ebmlSize.size < 0) return null;

  let pos = ebmlId.length + ebmlSize.length + ebmlSize.size;
  if (pos >= bytes.length) return null;

  // Locate Segment (0x18538067)
  const segId = readEbmlId(bytes, pos, bytes.length);
  if (!segId || segId.id !== 0x18538067) return null;
  const segSize = readEbmlSize(bytes, pos + segId.length, bytes.length);
  if (!segSize) return null;

  const segmentDataStart = pos + segId.length + segSize.length;
  const segmentLimit = segSize.size > 0
    ? Math.min(file.size, segmentDataStart + segSize.size)
    : file.size;

  let timestampScale = 1000000;
  let trackEntries = null;
  let foundInfo = false;
  let firstClusterOffset = -1;
  const seekPositions = new Map();

  pos = segmentDataStart;
  while (pos < bytes.length) {
    const idInfo = readEbmlId(bytes, pos, bytes.length);
    if (!idInfo) break;
    const sizeInfo = readEbmlSize(bytes, pos + idInfo.length, bytes.length);
    if (!sizeInfo) break;

    const dataStart = pos + idInfo.length + sizeInfo.length;

    // Stop initial scan when the first Cluster begins
    if (idInfo.id === 0x1f43b675) {
      firstClusterOffset = pos;
      break;
    }

    if (sizeInfo.size < 0) break;
    const dataEnd = dataStart + sizeInfo.size;

    if (dataEnd <= bytes.length) {
      if (idInfo.id === 0x114d9b74) {
        const seeks = parseEbmlSeekHead(bytes, dataStart, dataEnd);
        for (const [k, v] of seeks) seekPositions.set(k, v);
      } else if (idInfo.id === 0x1549a966) {
        timestampScale = parseEbmlInfo(bytes, dataStart, dataEnd).timestampScale;
        foundInfo = true;
      } else if (idInfo.id === 0x1654ae6b) {
        trackEntries = parseEbmlTracks(bytes, dataStart, dataEnd);
      }
      pos = dataEnd;
    } else {
      // Element extends past initial 512 KB slice — read it directly if Info or Tracks
      if (idInfo.id === 0x1549a966) {
        const el = await readEbmlElementAt(file, pos);
        if (el) {
          timestampScale = parseEbmlInfo(el.bytes, 0, el.bytes.length).timestampScale;
          foundInfo = true;
        }
      } else if (idInfo.id === 0x1654ae6b) {
        const el = await readEbmlElementAt(file, pos);
        if (el) {
          trackEntries = parseEbmlTracks(el.bytes, 0, el.bytes.length);
        }
      }
      break;
    }
  }

  // Follow SeekHead pointers if Info or Tracks are stored at the end of the file
  if (!foundInfo && seekPositions.has(0x1549a966)) {
    const el = await readEbmlElementAt(file, segmentDataStart + seekPositions.get(0x1549a966));
    if (el && el.id === 0x1549a966) {
      timestampScale = parseEbmlInfo(el.bytes, 0, el.bytes.length).timestampScale;
    }
  }
  if (!trackEntries && seekPositions.has(0x1654ae6b)) {
    const el = await readEbmlElementAt(file, segmentDataStart + seekPositions.get(0x1654ae6b));
    if (el && el.id === 0x1654ae6b) {
      trackEntries = parseEbmlTracks(el.bytes, 0, el.bytes.length);
    }
  }

  const entries = trackEntries || [];
  const audioTracks = [];
  const subtitleTracks = [];
  const unsupportedSubtitleTracks = [];
  let videoFrameDuration = 0;

  for (const t of entries) {
    // Per Matroska specification, omitted Language defaults to 'eng'
    const language = t.languageIetf || t.language || 'eng';

    if (t.trackType === 1 && !videoFrameDuration && t.defaultDuration > 0) {
      const dur = t.defaultDuration / 1e9;
      if (dur >= 1 / 120 && dur <= 1 / 8) {
        videoFrameDuration = dur;
      }
    } else if (t.trackType === 2) {
      audioTracks.push({
        trackNumber: t.trackNumber,
        language,
        label: t.name
      });
    } else if (t.trackType === 17) {
      if (t.codecId.startsWith('S_TEXT/')) {
        subtitleTracks.push({
          id: `mkv-sub-${t.trackNumber}`,
          mode: 'mkv-stream',
          trackNumber: t.trackNumber,
          language,
          label: t.name,
          codec: t.codecId,
          defaultDurationNs: t.defaultDuration,
          isDefault: Boolean(t.flagDefault || t.flagForced),
          cues: [] // Streamed progressively by mkv-subtitle-worker.js
        });
      } else {
        unsupportedSubtitleTracks.push({
          trackNumber: t.trackNumber,
          language,
          label: t.name,
          codec: t.codecId
        });
      }
    }
  }

  return {
    container: 'mkv',
    videoFrameDuration,
    audioTracks,
    subtitleTracks,
    unsupportedSubtitleTracks,
    mkvStreamInfo: subtitleTracks.length > 0
      ? {
          segmentDataStart,
          segmentLimit,
          firstClusterOffset: firstClusterOffset >= 0 ? firstClusterOffset : segmentDataStart,
          timestampScale,
          tracks: subtitleTracks.map((t) => ({
            trackNumber: t.trackNumber,
            codec: t.codec,
            defaultDurationNs: t.defaultDurationNs
          }))
        }
      : null
  };
}

/* ==========================================================================
   Public Entry Point
   ========================================================================== */

/**
 * Inspect a local video File for audio track metadata and embedded subtitles.
 * Fast and battery-friendly: only reads container headers (moov / EBML Tracks).
 *
 * @param {File} file
 */
export async function inspectContainerTracks(file) {
  if (!file || file.size < 16) return null;

  try {
    const magicBuf = await file.slice(0, 12).arrayBuffer();
    const magic = new Uint8Array(magicBuf);

    // EBML / MKV / WebM magic: 1A 45 DF A3
    if (magic[0] === 0x1a && magic[1] === 0x45 && magic[2] === 0xdf && magic[3] === 0xa3) {
      return await inspectMkvContainer(file);
    }

    // ISOBMFF / MP4 / M4V / MOV
    const topType = readFourCC(magic, 4);
    if (MP4_TOP_TYPES.has(topType)) {
      return await inspectMp4Container(file);
    }
  } catch {
    // Container parsing is progressive enhancement — never disrupt native playback
  }

  return null;
}
