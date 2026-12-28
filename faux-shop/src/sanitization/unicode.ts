// Unicode sanitization - defense against invisible characters and homoglyphs
import type { SanitizationFlags, SanitizationStage } from './types';

// Dangerous Unicode ranges that should be removed
const DANGEROUS_UNICODE = [
  /[\u200C-\u200F]/g, // Zero-width characters
  /[\u2060-\u2064]/g, // Word joiner, invisible times, etc.
  /[\uFEFF]/g,        // Byte order mark
  /[\u202A-\u202E]/g, // Bidirectional text controls (RLO, LRO, etc.)
  /[\u2066-\u2069]/g, // Additional bidi controls
  /[\u00AD]/g,        // Soft hyphen
  /[\u034F]/g,        // Combining grapheme joiner
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, // Control characters, except tab and line breaks
  /[\u007F-\u009F]/g, // Delete and C1 controls
];

// Characters that look like ASCII but aren't (homoglyphs)
const HOMOGLYPH_MAP: Record<string, string> = {
  '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041A': 'K', // Cyrillic capitals
  '\u041C': 'M', '\u041D': 'H', '\u041E': 'O', '\u0420': 'P',
  '\u0421': 'C', '\u0422': 'T', '\u0425': 'X', '\u0423': 'Y',
  '\u0406': 'I', '\u0408': 'J', '\u0405': 'S', '\u0455': 's',
  '\u0430': 'a', // Cyrillic а
  '\u0435': 'e', // Cyrillic е
  '\u043E': 'o', // Cyrillic о
  '\u0440': 'p', // Cyrillic р
  '\u0441': 'c', // Cyrillic с
  '\u0445': 'x', // Cyrillic х
  '\u0443': 'y', // Cyrillic у
  '\u0456': 'i', // Cyrillic і
  '\u0458': 'j', // Cyrillic ј
  '\u04BB': 'h', // Cyrillic һ
  '\u2010': '-', // Hyphen
  '\u2011': '-', // Non-breaking hyphen
  '\u2212': '-', // Minus sign
  '\uFF0D': '-', // Fullwidth hyphen-minus
  '\u2018': "'", // Left single quote
  '\u2019': "'", // Right single quote
  '\u201C': '"', // Left double quote
  '\u201D': '"', // Right double quote
  '\uFF02': '"', // Fullwidth quotation mark
  '\u2024': '.', // One dot leader
  '\uFF0E': '.', // Fullwidth full stop
};

/** Zero-width spaces mark a word boundary, so a run of them reads as a space. */
const ZERO_WIDTH_SPACES = /\u200B+/g;

/**
 * The text with zero-width spaces taken out rather than read as spaces. They can
 * be used to split a word as well as to join two, so detection looks at both.
 */
export function withoutZeroWidthSpaces(input: string): string {
  return input.replace(ZERO_WIDTH_SPACES, '');
}

export function filterDangerousUnicode(input: string, flags: SanitizationFlags): { output: string; stage: SanitizationStage } {
  // Every kind of line break becomes a newline, keeping the words on either
  // side of it apart.
  let output = input.replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n');
  let modificationsCount = 0;
  const details: Record<string, number> = {};

  const zeroWidthSpaces = output.match(ZERO_WIDTH_SPACES);
  if (zeroWidthSpaces) {
    details.zero_width_space = zeroWidthSpaces.length;
    modificationsCount += zeroWidthSpaces.length;
    flags.unicodeAnomalies = true;
    output = output.replace(ZERO_WIDTH_SPACES, ' ');
  }

  // Remove dangerous Unicode ranges
  for (const pattern of DANGEROUS_UNICODE) {
    const matches = output.match(pattern);
    if (matches) {
      details[pattern.source] = matches.length;
      modificationsCount += matches.length;
      flags.unicodeAnomalies = true;
    }
    output = output.replace(pattern, '');
  }

  // Replace homoglyphs
  for (const [homoglyph, replacement] of Object.entries(HOMOGLYPH_MAP)) {
    const regex = new RegExp(homoglyph, 'g');
    const matches = output.match(regex);
    if (matches) {
      details[`homoglyph_${homoglyph}`] = matches.length;
      modificationsCount += matches.length;
      flags.unicodeAnomalies = true;
    }
    output = output.replace(regex, replacement);
  }

  return {
    output,
    stage: {
      name: 'codepoint_filter',
      applied: true,
      modificationsCount,
      details: Object.keys(details).length > 0 ? details : undefined,
    },
  };
}

export function normalizeUnicode(input: string): { output: string; stage: SanitizationStage } {
  // NFKC normalization - most aggressive, collapses compatibility characters
  const output = input.normalize('NFKC');

  return {
    output,
    stage: {
      name: 'normalization',
      applied: true,
      modificationsCount: input.length !== output.length ? 1 : 0,
    },
  };
}

export function validateBytes(input: string): { valid: boolean; stage: SanitizationStage } {
  // Check for null bytes and other invalid sequences
  const hasNull = input.includes('\0');
  const hasInvalidUtf8 = /[\uFFFD]/.test(input); // Replacement character indicates bad encoding

  return {
    valid: !hasNull && !hasInvalidUtf8,
    stage: {
      name: 'byte_validation',
      applied: true,
      modificationsCount: 0,
      details: {
        hasNull,
        hasInvalidUtf8,
      },
    },
  };
}
