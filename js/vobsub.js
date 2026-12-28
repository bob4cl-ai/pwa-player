/**
 * Lightweight DVD VobSub (mp4s / subp) Sub-Picture Unit (SPU) Decoder & Canvas Renderer
 *
 * Designed for minimal battery and memory usage:
 * - Decodes only ONE ~2–8 KB SPU packet at a time when playback crosses a cue boundary
 * - Uses binary search over sorted sample timestamps on native video timeupdate/seeked events
 * - Zero idle requestAnimationFrame loops
 */

const DEFAULT_PALETTE_RGBA = [
  [0, 0, 0],       // 0: black
  [255, 255, 255], // 1: white
  [16, 16, 16],    // 2: dark outline
  [200, 200, 200], // 3: light gray
  [255, 255, 0],   // 4: yellow
  [180, 180, 180],
  [128, 128, 128],
  [64, 64, 64],
  [240, 240, 240],
  [32, 32, 32],
  [220, 220, 220],
  [96, 96, 96],
  [255, 255, 255],
  [0, 0, 0],
  [192, 192, 192],
  [255, 255, 255]
];

function clampByte(v) {
  return v < 0 ? 0 : (v > 255 ? 255 : Math.round(v));
}

function yCrCbToRgb(y, cr, cb) {
  // ITU-R BT.601 studio-swing YCrCb -> RGB (standard DVD PGC CLUT conversion)
  const c = y - 16;
  const d = cb - 128;
  const e = cr - 128;
  const r = clampByte(1.164383 * c + 1.596027 * e);
  const g = clampByte(1.164383 * c - 0.391762 * d - 0.812968 * e);
  const b = clampByte(1.164383 * c + 2.017232 * d);
  return [r, g, b];
}

/**
 * Parse a 16-entry RGB palette from MP4 `esds` DecoderSpecificInfo bytes.
 * Supports both:
 * 1. Binary 64-byte DVD PGC CLUT (16 × [0x00, Y, Cr, Cb]) written by HandBrake / MP4Box
 * 2. ASCII `.idx` header (`palette: RRGGBB, ...`) written by FFmpeg
 *
 * @param {Uint8Array | null} configBytes
 * @returns {{ palette: Array<[number, number, number]>, frameWidth: number, frameHeight: number }}
 */
export function parseVobSubConfig(configBytes) {
  let frameWidth = 0;
  let frameHeight = 0;

  if (!configBytes || configBytes.length === 0) {
    return { palette: DEFAULT_PALETTE_RGBA, frameWidth, frameHeight };
  }

  // Case 1: Binary 64-byte YCrCb CLUT (standard HandBrake / MP4Box mp4s esds)
  if (configBytes.length === 64) {
    let anyNonZero = false;
    const palette = [];
    for (let i = 0; i < 16; i++) {
      const y = configBytes[i * 4 + 1];
      const cr = configBytes[i * 4 + 2];
      const cb = configBytes[i * 4 + 3];
      if (y !== 0 || cr !== 0 || cb !== 0) anyNonZero = true;
      palette.push(yCrCbToRgb(y, cr, cb));
    }
    return {
      palette: anyNonZero ? palette : DEFAULT_PALETTE_RGBA,
      frameWidth,
      frameHeight
    };
  }

  // Case 2: ASCII `.idx` metadata (e.g. FFmpeg dvd_subtitle extradata)
  const text = new TextDecoder('latin1').decode(configBytes);
  const sizeMatch = text.match(/size:\s*(\d+)\s*x\s*(\d+)/i);
  if (sizeMatch) {
    frameWidth = parseInt(sizeMatch[1], 10) || 0;
    frameHeight = parseInt(sizeMatch[2], 10) || 0;
  }

  const palMatch = text.match(/palette:\s*([0-9a-fA-F,\s]+)/i);
  if (palMatch) {
    const hexEntries = palMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
    if (hexEntries.length >= 4) {
      const palette = [];
      for (let i = 0; i < 16; i++) {
        const hex = hexEntries[i] || 'ffffff';
        const val = parseInt(hex, 16);
        palette.push([(val >> 16) & 0xff, (val >> 8) & 0xff, val & 0xff]);
      }
      return { palette, frameWidth, frameHeight };
    }
  }

  return { palette: DEFAULT_PALETTE_RGBA, frameWidth, frameHeight };
}

/**
 * Decode a single DVD Sub-Picture Unit (SPU) packet into RGBA pixel data and display bounds.
 *
 * @param {Uint8Array} packet
 * @param {Array<[number, number, number]>} palette
 * @returns {{
 *   x: number,
 *   y: number,
 *   width: number,
 *   height: number,
 *   rgba: Uint8ClampedArray,
 *   startDelaySec: number,
 *   stopDelaySec: number | null
 * } | null}
 */
export function decodeDvdSpuPacket(packet, palette = DEFAULT_PALETTE_RGBA) {
  if (!packet || packet.length < 10) return null;

  let data = packet;
  let pktSize = (data[0] << 8) | data[1];
  let ctrlOffset = (data[2] << 8) | data[3];

  // Some muxers prepend an extra 2-byte sample length header before the SPU packet
  if ((pktSize === 0 || ctrlOffset >= data.length || ctrlOffset < 4) && data.length > 12) {
    const altSize = (data[2] << 8) | data[3];
    const altCtrl = (data[4] << 8) | data[5];
    if (altSize > 4 && altCtrl >= 4 && altCtrl < data.length - 2) {
      data = data.subarray(2);
      pktSize = altSize;
      ctrlOffset = altCtrl;
    }
  }

  const limit = Math.min(data.length, pktSize > 0 ? pktSize : data.length);
  if (ctrlOffset < 4 || ctrlOffset + 4 > limit) return null;

  let colorMap = [0, 1, 2, 3];
  let alphaMap = [0, 15, 15, 15];
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  let pxdTop = 0;
  let pxdBot = 0;
  let startDelaySec = 0;
  let stopDelaySec = null;

  // Walk SP_DCSQ (Display Control Sequence Table)
  let seqPos = ctrlOffset;
  const visited = new Set();

  while (seqPos + 4 <= limit && !visited.has(seqPos)) {
    visited.add(seqPos);
    const delayTicks = (data[seqPos] << 8) | data[seqPos + 1];
    const nextSeq = (data[seqPos + 2] << 8) | data[seqPos + 3];
    const delaySec = (delayTicks * 1024) / 90000;

    let cmdPos = seqPos + 4;
    while (cmdPos < limit) {
      const cmd = data[cmdPos++];
      if (cmd === 0xff) {
        break; // CMD_END
      } else if (cmd === 0x00 || cmd === 0x01) {
        // FSTA_DSP / STA_DSP
        startDelaySec = delaySec;
      } else if (cmd === 0x02) {
        // STP_DSP
        stopDelaySec = delaySec;
      } else if (cmd === 0x03) {
        // SET_COLOR: 2 bytes -> e2, e1, p, b (indices 3, 2, 1, 0)
        if (cmdPos + 2 > limit) break;
        const b0 = data[cmdPos++];
        const b1 = data[cmdPos++];
        colorMap = [b1 & 0x0f, (b1 >> 4) & 0x0f, b0 & 0x0f, (b0 >> 4) & 0x0f];
      } else if (cmd === 0x04) {
        // SET_CONTR: 2 bytes -> alpha 0..15 for indices 3, 2, 1, 0
        if (cmdPos + 2 > limit) break;
        const b0 = data[cmdPos++];
        const b1 = data[cmdPos++];
        alphaMap = [b1 & 0x0f, (b1 >> 4) & 0x0f, b0 & 0x0f, (b0 >> 4) & 0x0f];
      } else if (cmd === 0x05) {
        // SET_DAREA: 6 bytes -> 12-bit x1, x2, y1, y2
        if (cmdPos + 6 > limit) break;
        const d0 = data[cmdPos++];
        const d1 = data[cmdPos++];
        const d2 = data[cmdPos++];
        const d3 = data[cmdPos++];
        const d4 = data[cmdPos++];
        const d5 = data[cmdPos++];
        x1 = (d0 << 4) | (d1 >> 4);
        x2 = ((d1 & 0x0f) << 8) | d2;
        y1 = (d3 << 4) | (d4 >> 4);
        y2 = ((d4 & 0x0f) << 8) | d5;
      } else if (cmd === 0x06) {
        // SET_DSPXA: top-field offset (2B), bottom-field offset (2B)
        if (cmdPos + 4 > limit) break;
        pxdTop = (data[cmdPos] << 8) | data[cmdPos + 1];
        pxdBot = (data[cmdPos + 2] << 8) | data[cmdPos + 3];
        cmdPos += 4;
      } else if (cmd === 0x07) {
        // CHG_COLCON: variable length (2-byte total size including length word)
        if (cmdPos + 2 > limit) break;
        const len = (data[cmdPos] << 8) | data[cmdPos + 1];
        cmdPos += Math.max(2, len);
      } else {
        break;
      }
    }

    if (nextSeq === seqPos || nextSeq < ctrlOffset || nextSeq >= limit) break;
    seqPos = nextSeq;
  }

  const width = x2 - x1 + 1;
  const height = y2 - y1 + 1;
  if (width <= 0 || height <= 0 || width > 2048 || height > 2048) return null;
  if (pxdTop <= 0 || pxdTop >= limit) return null;

  // Precompute 4 RGBA colors for pixel values 0..3
  const rgbaLut = new Uint8Array(16);
  for (let i = 0; i < 4; i++) {
    const rgb = palette[colorMap[i] & 0x0f] || DEFAULT_PALETTE_RGBA[i];
    rgbaLut[i * 4] = rgb[0];
    rgbaLut[i * 4 + 1] = rgb[1];
    rgbaLut[i * 4 + 2] = rgb[2];
    rgbaLut[i * 4 + 3] = Math.round(((alphaMap[i] & 0x0f) / 15) * 255);
  }

  const rgba = new Uint8ClampedArray(width * height * 4);

  const decodeField = (startByteOffset, startRow, fieldEndByte) => {
    if (startByteOffset <= 0 || startByteOffset >= fieldEndByte) return;
    let nibblePos = startByteOffset * 2;
    const maxNibbles = fieldEndByte * 2;

    const nextNibble = () => {
      if (nibblePos >= maxNibbles) return 0;
      const byteVal = data[nibblePos >> 1];
      const val = (nibblePos & 1) === 0 ? (byteVal >> 4) & 0x0f : byteVal & 0x0f;
      nibblePos++;
      return val;
    };

    for (let row = startRow; row < height; row += 2) {
      let col = 0;
      const rowBase = row * width * 4;

      while (col < width && nibblePos < maxNibbles) {
        let code = nextNibble();
        if (code < 0x04) {
          code = (code << 4) | nextNibble();
          if (code < 0x10) {
            code = (code << 4) | nextNibble();
            if (code < 0x40) {
              code = (code << 4) | nextNibble();
            }
          }
        }

        const colorIdx = code & 0x03;
        let count = code >> 2;
        if (count === 0) {
          count = width - col; // 16-bit code with 0 count = fill to end of line
        }

        const r = rgbaLut[colorIdx * 4];
        const g = rgbaLut[colorIdx * 4 + 1];
        const b = rgbaLut[colorIdx * 4 + 2];
        const a = rgbaLut[colorIdx * 4 + 3];

        const drawEnd = Math.min(width, col + count);
        if (a > 0) {
          for (let px = col; px < drawEnd; px++) {
            const o = rowBase + px * 4;
            rgba[o] = r;
            rgba[o + 1] = g;
            rgba[o + 2] = b;
            rgba[o + 3] = a;
          }
        }
        col = drawEnd;
      }

      // Byte-align at end of scanline
      if ((nibblePos & 1) !== 0) {
        nibblePos++;
      }
    }
  };

  const topFieldEnd = (pxdBot > pxdTop && pxdBot <= limit) ? pxdBot : ctrlOffset;
  const botFieldEnd = ctrlOffset > pxdBot ? ctrlOffset : limit;

  decodeField(pxdTop, 0, topFieldEnd);
  if (pxdBot > 0 && pxdBot < limit) {
    decodeField(pxdBot, 1, botFieldEnd);
  }

  return { x: x1, y: y1, width, height, rgba, startDelaySec, stopDelaySec };
}

/**
 * On-demand VobSub Bitmap Subtitle Overlay Controller.
 * Draws decoded DVD SPU bitmaps onto a transparent <canvas> over the video.
 */
export class BitmapSubtitleRenderer {
  /**
   * @param {HTMLCanvasElement} canvasEl
   */
  constructor(canvasEl) {
    this._canvas = canvasEl;
    this._ctx = canvasEl ? canvasEl.getContext('2d') : null;
    this._activeTrack = null;
    this._file = null;
    this._lastSampleIdx = -1;
    this._renderSeq = 0;
  }

  setTrack(file, track) {
    this._file = file || null;
    this._activeTrack = track || null;
    this._lastSampleIdx = -1;
    this._renderSeq += 1;
    this.clearCanvas();
  }

  clear() {
    this.setTrack(null, null);
  }

  clearCanvas() {
    if (!this._canvas || !this._ctx) return;
    this._ctx.clearRect(0, 0, this._canvas.width, this._canvas.height);
    this._canvas.hidden = true;
  }

  /**
   * Find the sample active at `timeSec` via binary search.
   * @param {Array<{ start: number, end: number }>} samples
   * @param {number} timeSec
   * @returns {number} Sample index or -1
   */
  _findSampleIndex(samples, timeSec) {
    let lo = 0;
    let hi = samples.length - 1;
    let candidate = -1;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].start <= timeSec) {
        candidate = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (candidate >= 0) {
      const s = samples[candidate];
      const maxEnd = s.end > s.start ? s.end : s.start + 6;
      if (timeSec <= maxEnd) return candidate;
    }
    return -1;
  }

  /**
   * Update bitmap subtitle display for the current video playback timestamp.
   * Called from video timeupdate / seeked events (zero polling).
   * @param {number} timeSec
   */
  async update(timeSec) {
    if (!this._activeTrack || !this._file || !this._canvas || !this._ctx) return;

    const samples = this._activeTrack.samples;
    if (!samples || samples.length === 0) return;

    const idx = this._findSampleIndex(samples, timeSec);
    if (idx === -1) {
      if (this._lastSampleIdx !== -1) {
        this._lastSampleIdx = -1;
        this.clearCanvas();
      }
      return;
    }

    // Check cached SPU stop time if we already decoded this sample
    const sample = samples[idx];
    if (typeof sample._spuStopSec === 'number' && timeSec > sample._spuStopSec) {
      if (this._lastSampleIdx !== -1) {
        this._lastSampleIdx = -1;
        this.clearCanvas();
      }
      return;
    }

    if (idx === this._lastSampleIdx) return;
    this._lastSampleIdx = idx;

    const seq = ++this._renderSeq;
    try {
      const buf = await this._file.slice(sample.offset, sample.offset + sample.size).arrayBuffer();
      if (seq !== this._renderSeq || !this._activeTrack) return;

      const decoded = decodeDvdSpuPacket(new Uint8Array(buf), this._activeTrack.palette);
      if (!decoded) {
        this.clearCanvas();
        return;
      }

      if (decoded.stopDelaySec !== null && decoded.stopDelaySec > decoded.startDelaySec) {
        sample._spuStopSec = sample.start + decoded.stopDelaySec;
        if (timeSec > sample._spuStopSec) {
          this.clearCanvas();
          return;
        }
      }

      const frameW = Math.max(
        this._activeTrack.frameWidth || 720,
        decoded.x + decoded.width
      );
      const frameH = Math.max(
        this._activeTrack.frameHeight || (decoded.y + decoded.height > 480 ? 576 : 480),
        decoded.y + decoded.height
      );

      if (this._canvas.width !== frameW || this._canvas.height !== frameH) {
        this._canvas.width = frameW;
        this._canvas.height = frameH;
      }

      this._ctx.clearRect(0, 0, frameW, frameH);
      const imgData = new ImageData(decoded.rgba, decoded.width, decoded.height);
      this._ctx.putImageData(imgData, decoded.x, decoded.y);
      this._canvas.hidden = false;
    } catch {
      if (seq === this._renderSeq) this.clearCanvas();
    }
  }
}
