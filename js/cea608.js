/**
 * Lightweight CEA-608 (c608 / clcp) Closed Caption Decoder for MP4 / M4V / MOV
 *
 * Parses QuickTime/Apple `c608` caption track samples (`cdat` atoms) into clean
 * timed WebVTT cues ({ start, end, text }) with zero external dependencies.
 */

// Standard CEA-608 basic character set remappings over 7-bit ASCII
const BASIC_REMAP = {
  0x2a: 'á',
  0x5c: 'é',
  0x5e: 'í',
  0x5f: 'ó',
  0x60: 'ú',
  0x7b: 'ç',
  0x7c: '÷',
  0x7d: 'Ñ',
  0x7e: 'ñ',
  0x7f: '█'
};

// Special North American character set (0x11 / 0x19 + 0x30..0x3F)
const SPECIAL_CHARS = [
  '®', '°', '½', '¿', '™', '¢', '£', '♪',
  'à', ' ', 'è', 'â', 'ê', 'î', 'ô', 'û'
];

// Extended Spanish/French/Miscellaneous (0x12 / 0x1A + 0x20..0x3F)
const EXT_SET_1 = [
  'Á', 'É', 'Ó', 'Ú', 'Ü', 'ü', '‘', '¡',
  '*', "'", '—', '©', '℠', '•', '“', '”',
  'À', 'Â', 'Ç', 'È', 'Ê', 'Ë', 'ë', 'Î',
  'Ï', 'ï', 'Ô', 'Ù', 'ù', 'Û', '«', '»'
];

// Extended Portuguese/German/Danish (0x13 / 0x1B + 0x20..0x3F)
const EXT_SET_2 = [
  'Ã', 'ã', 'Í', 'Ì', 'ì', 'Ò', 'ò', 'Õ',
  'õ', '{', '}', '\\', '^', '_', '|', '~',
  'Ä', 'ä', 'Ö', 'ö', 'ß', '¥', '¤', '│',
  'Å', 'å', 'Ø', 'ø', '┌', '┐', '└', '┘'
];

const PAC_ROW_MAP = [11, 1, 2, 3, 4, 12, 13, 14, 15, 5, 6, 7, 8, 9, 10];

function mapBasicChar(code) {
  if (BASIC_REMAP[code]) return BASIC_REMAP[code];
  if (code >= 0x20 && code <= 0x7e) return String.fromCharCode(code);
  return '';
}

function extractCdatPairs(sampleBytes) {
  const pairs = [];
  if (!sampleBytes || sampleBytes.length < 2) return pairs;

  // Standard QuickTime c608 samples wrap raw pairs inside 'cdat' atoms
  let pos = 0;
  let foundAtom = false;
  while (pos + 8 <= sampleBytes.length) {
    const size =
      ((sampleBytes[pos] << 24) >>> 0) +
      (sampleBytes[pos + 1] << 16) +
      (sampleBytes[pos + 2] << 8) +
      sampleBytes[pos + 3];
    const t0 = sampleBytes[pos + 4];
    const t1 = sampleBytes[pos + 5];
    const t2 = sampleBytes[pos + 6];
    const t3 = sampleBytes[pos + 7];
    const type = String.fromCharCode(t0, t1, t2, t3);

    if (size < 8 || pos + size > sampleBytes.length) break;
    foundAtom = true;
    if (type === 'cdat') {
      for (let i = pos + 8; i + 1 < pos + size; i += 2) {
        pairs.push([sampleBytes[i] & 0x7f, sampleBytes[i + 1] & 0x7f]);
      }
    }
    pos += size;
  }

  // Fallback if sample contains raw byte pairs directly without atom wrapper
  if (!foundAtom) {
    for (let i = 0; i + 1 < sampleBytes.length; i += 2) {
      pairs.push([sampleBytes[i] & 0x7f, sampleBytes[i + 1] & 0x7f]);
    }
  }

  return pairs;
}

/**
 * Decode an array of `{ start, end, bytes }` c608 samples into timed WebVTT cues.
 * Focuses on CC1 (channel 1), which carries primary closed captions in .m4v files.
 *
 * @param {Array<{ start: number, end: number, bytes: Uint8Array }>} samples
 * @returns {Array<{ start: number, end: number, text: string }>}
 */
export function decodeCea608Samples(samples) {
  const cues = [];
  let mode = 'pop'; // 'pop' | 'rollup' | 'paint'
  let rollupRows = 2;
  let currentChannel = 0;

  let nonDisplayed = new Map(); // row -> string
  let displayed = new Map();    // row -> string
  let activeRow = 15;
  let displayedStart = null;

  let lastCtrlA = -1;
  let lastCtrlB = -1;

  const getActiveMap = () => (mode === 'pop' ? nonDisplayed : displayed);

  const mapToText = (rowMap) => {
    const rows = Array.from(rowMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, text]) => text.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    return rows.join('\n').trim();
  };

  const commitDisplayed = (endTime) => {
    if (displayedStart === null) return;
    const text = mapToText(displayed);
    if (text) {
      const end = endTime > displayedStart ? endTime : displayedStart + 2.5;
      cues.push({ start: displayedStart, end, text });
    }
    displayedStart = null;
  };

  const appendText = (ch, timestamp) => {
    if (!ch || currentChannel !== 0) return;
    const target = getActiveMap();
    if (mode !== 'pop' && displayedStart === null) {
      displayedStart = timestamp;
    }
    const prev = target.get(activeRow) || '';
    target.set(activeRow, prev + ch);
  };

  const backspace = () => {
    const target = getActiveMap();
    const prev = target.get(activeRow) || '';
    if (prev.length > 0) {
      target.set(activeRow, prev.slice(0, -1));
    }
  };

  for (let s = 0; s < samples.length; s++) {
    const sample = samples[s];
    const pairs = extractCdatPairs(sample.bytes);

    for (let p = 0; p < pairs.length; p++) {
      const b1 = pairs[p][0];
      const b2 = pairs[p][1];

      // Null padding
      if (b1 === 0x00 && b2 === 0x00) {
        lastCtrlA = -1;
        lastCtrlB = -1;
        continue;
      }

      // Control code (0x10..0x1F)
      if (b1 >= 0x10 && b1 <= 0x1f) {
        // Deduplicate consecutive identical control code pairs per CEA-608 spec
        if (b1 === lastCtrlA && b2 === lastCtrlB) {
          lastCtrlA = -1;
          lastCtrlB = -1;
          continue;
        }
        lastCtrlA = b1;
        lastCtrlB = b2;

        const ch = (b1 & 0x08) ? 1 : 0;
        const b1Norm = b1 & 0xf7; // normalize channel bit

        // Miscellaneous control codes (0x14 / 0x1C)
        if (b1Norm === 0x14 && b2 >= 0x20 && b2 <= 0x2f) {
          currentChannel = ch;
          if (currentChannel !== 0) continue;

          switch (b2) {
            case 0x20: // RCL — Resume Caption Loading (Pop-On)
              mode = 'pop';
              break;
            case 0x21: // BS — Backspace
              backspace();
              break;
            case 0x24: // DER — Delete to End of Row
              getActiveMap().delete(activeRow);
              break;
            case 0x25: // RU2
            case 0x26: // RU3
            case 0x27: // RU4
              commitDisplayed(sample.start);
              mode = 'rollup';
              rollupRows = b2 - 0x23;
              activeRow = 15;
              break;
            case 0x29: // RDC — Resume Direct Captioning (Paint-On)
              mode = 'paint';
              break;
            case 0x2c: // EDM — Erase Displayed Memory
              commitDisplayed(sample.start);
              displayed.clear();
              break;
            case 0x2d: // CR — Carriage Return (Roll-Up)
              if (mode === 'rollup') {
                commitDisplayed(sample.start);
                const next = new Map();
                const minKeep = 16 - rollupRows;
                for (const [r, txt] of displayed.entries()) {
                  if (r - 1 >= minKeep) next.set(r - 1, txt);
                }
                displayed = next;
                activeRow = 15;
                if (displayed.size > 0) displayedStart = sample.start;
              }
              break;
            case 0x2e: // ENM — Erase Non-Displayed Memory
              nonDisplayed.clear();
              break;
            case 0x2f: // EOC — End of Caption (flip non-displayed -> displayed)
              commitDisplayed(sample.start);
              displayed = new Map(nonDisplayed);
              nonDisplayed.clear();
              displayedStart = displayed.size > 0 ? sample.start : null;
              break;
            default:
              break;
          }
          continue;
        }

        // Special North American characters (0x11 / 0x19 + 0x30..0x3F)
        if (b1Norm === 0x11 && b2 >= 0x30 && b2 <= 0x3f) {
          currentChannel = ch;
          appendText(SPECIAL_CHARS[b2 - 0x30] || '', sample.start);
          continue;
        }

        // Extended character sets (0x12/0x13 + 0x20..0x3F) — replace preceding fallback char
        if ((b1Norm === 0x12 || b1Norm === 0x13) && b2 >= 0x20 && b2 <= 0x3f) {
          currentChannel = ch;
          if (currentChannel === 0) {
            backspace();
            const table = b1Norm === 0x12 ? EXT_SET_1 : EXT_SET_2;
            appendText(table[b2 - 0x20] || '', sample.start);
          }
          continue;
        }

        // Preamble Address Code (PAC) — sets active row
        if (b2 >= 0x40 && b2 <= 0x7f) {
          currentChannel = ch;
          if (currentChannel === 0) {
            const idx = ((b1Norm - 0x10) << 1) | ((b2 >= 0x60) ? 1 : 0);
            if (idx >= 0 && idx < PAC_ROW_MAP.length) {
              activeRow = PAC_ROW_MAP[idx];
            }
          }
          continue;
        }

        continue;
      }

      // Printable text bytes
      lastCtrlA = -1;
      lastCtrlB = -1;
      if (b1 >= 0x20) appendText(mapBasicChar(b1), sample.start);
      if (b2 >= 0x20) appendText(mapBasicChar(b2), sample.start);
    }
  }

  if (samples.length > 0) {
    const lastEnd = samples[samples.length - 1].end || (samples[samples.length - 1].start + 3);
    commitDisplayed(lastEnd);
  }

  return cues;
}
