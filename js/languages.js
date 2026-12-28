/**
 * Human-readable language name resolution for audio and subtitle tracks.
 *
 * Uses built-in Intl.DisplayNames (zero bundle overhead) plus an ISO 639-2/B
 * bibliographic alias table so MKV/MP4 tags like "eng", "spa", "fre", "ger",
 * "chi", "dut", "jpn", "en-US", etc. consistently display as "English",
 * "Spanish", "French", "German", "Chinese", "Dutch", "Japanese", etc.
 */

const ISO_639_2_TO_1 = {
  // ISO 639-2/B (bibliographic) codes frequently found in MKV/MP4 containers
  alb: 'sq',
  arm: 'hy',
  baq: 'eu',
  bur: 'my',
  chi: 'zh',
  cze: 'cs',
  dut: 'nl',
  fre: 'fr',
  geo: 'ka',
  ger: 'de',
  gre: 'el',
  ice: 'is',
  mac: 'mk',
  mao: 'mi',
  may: 'ms',
  per: 'fa',
  rum: 'ro',
  slo: 'sk',
  tib: 'bo',
  wel: 'cy',

  // Common ISO 639-2/T (terminologic) 3-letter codes
  ara: 'ar',
  ben: 'bn',
  bul: 'bg',
  cat: 'ca',
  ces: 'cs',
  cmn: 'zh',
  dan: 'da',
  deu: 'de',
  ell: 'el',
  eng: 'en',
  est: 'et',
  eus: 'eu',
  fas: 'fa',
  fin: 'fi',
  fra: 'fr',
  glg: 'gl',
  heb: 'he',
  hin: 'hi',
  hrv: 'hr',
  hun: 'hu',
  hye: 'hy',
  ind: 'id',
  isl: 'is',
  ita: 'it',
  jpn: 'ja',
  kan: 'kn',
  kat: 'ka',
  kor: 'ko',
  lat: 'la',
  lav: 'lv',
  lit: 'lt',
  mal: 'ml',
  mar: 'mr',
  mkd: 'mk',
  mri: 'mi',
  msa: 'ms',
  mya: 'my',
  nld: 'nl',
  nob: 'nb',
  nno: 'nn',
  nor: 'no',
  pan: 'pa',
  pol: 'pl',
  por: 'pt',
  ron: 'ro',
  rus: 'ru',
  slk: 'sk',
  slv: 'sl',
  spa: 'es',
  sqi: 'sq',
  srp: 'sr',
  swe: 'sv',
  tam: 'ta',
  tel: 'te',
  tgl: 'tl',
  tha: 'th',
  tur: 'tr',
  ukr: 'uk',
  urd: 'ur',
  vie: 'vi',
  yue: 'yue',
  zho: 'zh'
};

const UNDETERMINED_CODES = new Set(['und', 'unk', 'zxx', 'mis', 'mul', 'qaa', '']);

const GENERIC_AUDIO_LABEL_RE = /^(stereo|mono|dual\s*mono|surround|surround\s*[\d.]+|[\d.]+(\s*ch(annels?)?)?|aac|ac-?3|e-?ac-?3|dts(-hd)?|flac|opus|vorbis|mp3|pcm|truehd|atmos|sound\s*handler|audio(\s*handler|\s*track)?(\s*\d+)?|track\s*\d+|default|main|primary|iso\s*media.*|gpac.*)$/i;
const GENERIC_SUBTITLE_LABEL_RE = /^(subtitle\s*handler|subtitle(\s*track)?(\s*\d+)?|text\s*handler|closed\s*caption(\s*handler)?|caption\s*handler|vobsub(\s*handler)?|subpicture(\s*handler)?|timed\s*text|track\s*\d+|tx3g|sbtl|subt|subp|clcp|mp4s|c608|wvtt|stpp|utf-?8|srt|ass|ssa|webvtt|default|iso\s*media.*|gpac.*|apple\s*text\s*media\s*handler)$/i;

let displayNames = null;
try {
  if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
    displayNames = new Intl.DisplayNames(['en'], { type: 'language' });
  }
} catch {
  displayNames = null;
}

/**
 * Normalize an ISO 639-1/2 or BCP-47 language code for Intl.DisplayNames.
 * @param {string} rawCode
 * @returns {string}
 */
export function normalizeLanguageCode(rawCode) {
  if (!rawCode || typeof rawCode !== 'string') return '';
  const cleaned = rawCode.trim().replace(/_/g, '-');
  if (!cleaned) return '';

  const parts = cleaned.split('-');
  const primary = parts[0].toLowerCase();
  if (UNDETERMINED_CODES.has(primary)) return '';

  const mappedPrimary = ISO_639_2_TO_1[primary] || primary;
  parts[0] = mappedPrimary;
  return parts.join('-');
}

/**
 * Resolve a language code (e.g. "en", "eng", "spa", "fre", "pt-BR") to a
 * human-readable language name (e.g. "English", "Spanish", "French").
 * @param {string} rawCode
 * @returns {string}
 */
export function resolveLanguageName(rawCode) {
  const normalized = normalizeLanguageCode(rawCode);
  if (!normalized) return '';

  if (displayNames) {
    try {
      const resolved = displayNames.of(normalized);
      if (resolved && resolved.toLowerCase() !== normalized.toLowerCase()) {
        return resolved.charAt(0).toUpperCase() + resolved.slice(1);
      }
    } catch {
      // Fall through to primary subtag retry
    }

    const primary = normalized.split('-')[0];
    if (primary !== normalized) {
      try {
        const resolvedPrimary = displayNames.of(primary);
        if (resolvedPrimary && resolvedPrimary.toLowerCase() !== primary.toLowerCase()) {
          return resolvedPrimary.charAt(0).toUpperCase() + resolvedPrimary.slice(1);
        }
      } catch {
        // Ignore invalid subtag
      }
    }
  }

  return '';
}

/**
 * Build a clean human-readable display name for an audio or subtitle track,
 * prioritizing language name (English, Spanish, French, etc.) over generic
 * codec/channel/handler labels like "Stereo" or "SubtitleHandler".
 *
 * @param {{
 *   language?: string,
 *   label?: string,
 *   index?: number,
 *   duplicateLanguage?: boolean,
 *   kind?: 'audio' | 'subtitle',
 *   codec?: string
 * }} info
 * @returns {string}
 */
export function formatTrackDisplayName({
  language = '',
  label = '',
  index = 0,
  duplicateLanguage = false,
  kind = 'audio',
  codec = ''
}) {
  const cleanLabel = (label || '').trim();
  const langName = resolveLanguageName(language);
  const genericRe = kind === 'audio' ? GENERIC_AUDIO_LABEL_RE : GENERIC_SUBTITLE_LABEL_RE;
  const isGeneric = cleanLabel ? genericRe.test(cleanLabel) : false;

  if (langName) {
    if (!cleanLabel) {
      if (duplicateLanguage && (codec === 'c608' || codec === 'c708')) {
        return `${langName} (CC)`;
      }
      return langName;
    }

    const lowerLabel = cleanLabel.toLowerCase();
    const lowerLang = langName.toLowerCase();

    // If label already includes the full language name (e.g. "English (SDH)"), keep it clean
    if (lowerLabel.includes(lowerLang)) {
      return cleanLabel;
    }

    // Never append meaningless container handler names like "SubtitleHandler"
    if (kind === 'subtitle' && isGeneric) {
      if (duplicateLanguage && (codec === 'c608' || codec === 'c708')) {
        return `${langName} (CC)`;
      }
      return langName;
    }

    // For audio, only append generic descriptors like "Stereo" or "5.1" if multiple tracks share this language
    if (isGeneric && !duplicateLanguage) {
      return langName;
    }

    // Append meaningful extra info (e.g., "Commentary", "SDH", "Forced", or disambiguating "Stereo" vs "5.1")
    return `${langName} (${cleanLabel})`;
  }

  if (cleanLabel && !isGeneric) {
    // Check if the label itself is an ISO language code (e.g., "eng" or "spa")
    const labelAsLang = resolveLanguageName(cleanLabel);
    if (labelAsLang) return labelAsLang;
    return cleanLabel;
  }

  if (kind === 'subtitle' && (codec === 'c608' || codec === 'c708')) {
    return `Closed Captions ${index + 1}`;
  }

  return `Track ${index + 1}`;
}

/**
 * Compact pill label for the control dock button (e.g. "English", "Spanish", "French").
 * @param {string} displayName
 * @param {string} fallback
 * @returns {string}
 */
export function formatCompactPillLabel(displayName, fallback) {
  if (!displayName) return fallback;
  // Strip parenthetical detail for the compact button pill
  const base = displayName.replace(/\s*\([^)]*\)\s*/g, '').trim();
  if (!base) return fallback;
  return base.length > 10 ? `${base.slice(0, 9)}…` : base;
}
