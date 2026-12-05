/**
 * Spec-compliant PDF content stream lexer, word-span extractor,
 * and byte-preserving rewriter.
 *
 * Handles:
 * - Literal strings (...) with nested balanced parens, backslash & octal escapes
 * - Hex strings <...>
 * - Arrays [...] (preserving kerning numbers inside TJ arrays verbatim)
 * - Names /..., numbers, dicts <<...>>, operators, comments %...
 * - Graphics state font tracking (Tf, q, Q)
 * - 1-byte simple fonts and 2-byte Identity-H Type0 fonts
 */

export type ContentTokenKind =
  | "literal_string"
  | "hex_string"
  | "name"
  | "number"
  | "lbracket"
  | "rbracket"
  | "dict_start"
  | "dict_end"
  | "operator"
  | "inline_image";

export interface ContentToken {
  kind: ContentTokenKind;
  /** Start byte offset (inclusive) in the source stream */
  start: number;
  /** End byte offset (exclusive) in the source stream */
  end: number;
  /** ASCII text for name, number, operator, etc. */
  text: string;
  /** Decoded raw bytes for literal_string and hex_string */
  bytes?: Uint8Array;
}

export interface FontDecodingContext {
  fontKey: string;
  codeByteLength: 1 | 2;
  /** Decode a 1-byte or 2-byte character code to its Unicode string */
  decodeCode: (code: number) => string;
}

export interface GlyphOccurrence {
  streamId: string;
  tokenIndex: number;
  codeIndex: number;
  fontKey: string;
  codeByteLength: 1 | 2;
  code: number;
  text: string;
}

export interface WordSpan {
  word: string;
  glyphs: GlyphOccurrence[];
}

export interface GlyphReplacement {
  occurrence: GlyphOccurrence;
  targetUnicode: string;
}

export interface CodePatch {
  codeIndex: number;
  newCode: number;
  codeByteLength: 1 | 2;
}

function isWhitespace(b: number): boolean {
  return b === 0x00 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d || b === 0x20;
}

function isDelimiter(b: number): boolean {
  return (
    b === 0x28 || // (
    b === 0x29 || // )
    b === 0x3c || // <
    b === 0x3e || // >
    b === 0x5b || // [
    b === 0x5d || // ]
    b === 0x7b || // {
    b === 0x7d || // }
    b === 0x2f || // /
    b === 0x25 // %
  );
}

function isHexDigit(b: number): boolean {
  return (
    (b >= 0x30 && b <= 0x39) ||
    (b >= 0x41 && b <= 0x46) ||
    (b >= 0x61 && b <= 0x66)
  );
}

function hexVal(b: number): number {
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
  return b - 0x61 + 10;
}

function decodeAscii(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

function parseLiteralString(data: Uint8Array, start: number): { end: number; bytes: Uint8Array } {
  const out: number[] = [];
  let i = start + 1; // skip '('
  let depth = 1;

  while (i < data.length && depth > 0) {
    const b = data[i]!;
    if (b === 0x5c) {
      // Backslash escape
      i++;
      if (i >= data.length) break;
      const next = data[i]!;
      if (next === 0x6e) {
        out.push(0x0a); // \n
        i++;
      } else if (next === 0x72) {
        out.push(0x0d); // \r
        i++;
      } else if (next === 0x74) {
        out.push(0x09); // \t
        i++;
      } else if (next === 0x62) {
        out.push(0x08); // \b
        i++;
      } else if (next === 0x66) {
        out.push(0x0c); // \f
        i++;
      } else if (next === 0x28 || next === 0x29 || next === 0x5c) {
        out.push(next);
        i++;
      } else if (next === 0x0d) {
        // Line continuation \CR or \CRLF
        i++;
        if (i < data.length && data[i] === 0x0a) i++;
      } else if (next === 0x0a) {
        // Line continuation \LF
        i++;
      } else if (next >= 0x30 && next <= 0x37) {
        // 1 to 3 octal digits
        let oct = next - 0x30;
        i++;
        for (let k = 0; k < 2 && i < data.length; k++) {
          const d = data[i]!;
          if (d >= 0x30 && d <= 0x37) {
            oct = (oct << 3) | (d - 0x30);
            i++;
          } else {
            break;
          }
        }
        out.push(oct & 0xff);
      } else {
        // Unknown escape: ignore backslash per PDF spec
        out.push(next);
        i++;
      }
    } else if (b === 0x28) {
      depth++;
      out.push(b);
      i++;
    } else if (b === 0x29) {
      depth--;
      if (depth > 0) {
        out.push(b);
      }
      i++;
    } else if (b === 0x0d) {
      // Unescaped CR or CRLF normalizes to LF in PDF literal strings
      out.push(0x0a);
      i++;
      if (i < data.length && data[i] === 0x0a) i++;
    } else {
      out.push(b);
      i++;
    }
  }

  return { end: i, bytes: new Uint8Array(out) };
}

function parseHexString(data: Uint8Array, start: number): { end: number; bytes: Uint8Array } {
  const nibbles: number[] = [];
  let i = start + 1; // skip '<'

  while (i < data.length) {
    const b = data[i]!;
    if (b === 0x3e) {
      // '>'
      i++;
      break;
    }
    if (isHexDigit(b)) {
      nibbles.push(hexVal(b));
    }
    i++;
  }

  if (nibbles.length % 2 === 1) {
    nibbles.push(0);
  }

  const out = new Uint8Array(nibbles.length / 2);
  for (let j = 0; j < out.length; j++) {
    out[j] = (nibbles[j * 2]! << 4) | nibbles[j * 2 + 1]!;
  }
  return { end: i, bytes: out };
}

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

/**
 * Tokenize a raw PDF content stream into tokens with exact byte offsets.
 */
export function tokenizeContentStream(data: Uint8Array): ContentToken[] {
  const tokens: ContentToken[] = [];
  let i = 0;
  const len = data.length;

  while (i < len) {
    const b = data[i]!;

    // Skip whitespace
    if (isWhitespace(b)) {
      i++;
      continue;
    }

    // Skip comment %...\n
    if (b === 0x25) {
      while (i < len && data[i] !== 0x0a && data[i] !== 0x0d) {
        i++;
      }
      continue;
    }

    // Literal string (...)
    if (b === 0x28) {
      const start = i;
      const { end, bytes } = parseLiteralString(data, start);
      tokens.push({ kind: "literal_string", start, end, text: "", bytes });
      i = end;
      continue;
    }

    // Dict << or hex string <...>
    if (b === 0x3c) {
      if (i + 1 < len && data[i + 1] === 0x3c) {
        tokens.push({ kind: "dict_start", start: i, end: i + 2, text: "<<" });
        i += 2;
        continue;
      }
      const start = i;
      const { end, bytes } = parseHexString(data, start);
      tokens.push({ kind: "hex_string", start, end, text: "", bytes });
      i = end;
      continue;
    }

    // Dict >>
    if (b === 0x3e && i + 1 < len && data[i + 1] === 0x3e) {
      tokens.push({ kind: "dict_end", start: i, end: i + 2, text: ">>" });
      i += 2;
      continue;
    }

    // Array delimiters
    if (b === 0x5b) {
      tokens.push({ kind: "lbracket", start: i, end: i + 1, text: "[" });
      i++;
      continue;
    }
    if (b === 0x5d) {
      tokens.push({ kind: "rbracket", start: i, end: i + 1, text: "]" });
      i++;
      continue;
    }

    // Name /...
    if (b === 0x2f) {
      const start = i;
      i++;
      while (i < len && !isWhitespace(data[i]!) && !isDelimiter(data[i]!)) {
        i++;
      }
      tokens.push({
        kind: "name",
        start,
        end: i,
        text: decodeAscii(data, start, i),
      });
      continue;
    }

    // Regular token (number or operator)
    const start = i;
    while (i < len && !isWhitespace(data[i]!) && !isDelimiter(data[i]!)) {
      i++;
    }
    if (i === start) {
      // Straggler delimiter — skip safely
      i++;
      continue;
    }
    const text = decodeAscii(data, start, i);

    // Handle inline image data (ID ... EI) so binary image bytes aren't tokenized
    if (text === "ID") {
      // Skip single whitespace after ID, then scan for whitespace + EI + (whitespace|EOF)
      let j = i + 1;
      while (j + 2 < len) {
        if (
          isWhitespace(data[j]!) &&
          data[j + 1] === 0x45 && // E
          data[j + 2] === 0x49 && // I
          (j + 3 === len || isWhitespace(data[j + 3]!))
        ) {
          j += 3;
          break;
        }
        j++;
      }
      tokens.push({ kind: "inline_image", start, end: j, text: "ID..EI" });
      i = j;
      continue;
    }

    const kind: ContentTokenKind = NUMBER_RE.test(text) ? "number" : "operator";
    tokens.push({ kind, start, end: i, text });
  }

  return tokens;
}

/**
 * Decode raw string bytes into character codes (1-byte or 2-byte big-endian).
 */
export function bytesToCodes(bytes: Uint8Array, codeByteLength: 1 | 2): number[] {
  const codes: number[] = [];
  if (codeByteLength === 1) {
    for (let i = 0; i < bytes.length; i++) {
      codes.push(bytes[i]!);
    }
  } else {
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      codes.push((bytes[i]! << 8) | bytes[i + 1]!);
    }
  }
  return codes;
}

/**
 * Encode raw bytes as a PDF hex string `<...>`.
 */
export function encodeHexString(bytes: Uint8Array): Uint8Array {
  let hex = "<";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).toUpperCase().padStart(2, "0");
  }
  hex += ">";
  const out = new Uint8Array(hex.length);
  for (let i = 0; i < hex.length; i++) {
    out[i] = hex.charCodeAt(i);
  }
  return out;
}

/**
 * Encode raw bytes as a PDF literal string `(...)` with proper escaping.
 */
export function encodeLiteralString(bytes: Uint8Array): Uint8Array {
  const out: number[] = [0x28]; // '('
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0x28 || b === 0x29 || b === 0x5c) {
      out.push(0x5c, b);
    } else if (b === 0x0a) {
      out.push(0x5c, 0x6e);
    } else if (b === 0x0d) {
      out.push(0x5c, 0x72);
    } else if (b < 0x20 || b >= 0x7f) {
      const oct = b.toString(8).padStart(3, "0");
      out.push(0x5c, oct.charCodeAt(0), oct.charCodeAt(1), oct.charCodeAt(2));
    } else {
      out.push(b);
    }
  }
  out.push(0x29); // ')'
  return new Uint8Array(out);
}

const WORD_CHAR_RE = /^[\p{L}\p{N}]$/u;
const MATH_LOGIC_OP_RE = /^[<>=!&|≤≥≠]$/;

export interface ExtractWordSpansOptions {
  includeMathLogic?: boolean;
}

/**
 * Extract word spans from a tokenized content stream, tracking graphics state
 * font selection (Tf, q, Q) and text positioning (BT, ET, Td, TD, Tm, T*),
 * reconstructing words across both TJ kerning arrays and consecutive same-line
 * Tj operators (as emitted by Chrome/Skia/Type3 PDF generators).
 */
export function extractWordSpans(
  streamId: string,
  tokens: ContentToken[],
  resolveFont: (resourceName: string) => FontDecodingContext | null,
  options: ExtractWordSpansOptions = {}
): WordSpan[] {
  const { includeMathLogic = false } = options;
  const spans: WordSpan[] = [];
  const fontStack: Array<{ name: string | null; size: number }> = [];
  let currentFontName: string | null = null;
  let currentFontSize = 12;
  let lastTmY: number | null = null;
  let lastTmX: number | null = null;

  let currentGlyphs: GlyphOccurrence[] = [];
  let currentWord = "";
  let currentKind: "word" | "op" | null = null;

  function flushWord(): void {
    if (currentGlyphs.length > 0 && currentWord.length > 0) {
      spans.push({
        word: currentWord.normalize("NFC"),
        glyphs: currentGlyphs,
      });
    }
    currentGlyphs = [];
    currentWord = "";
    currentKind = null;
  }

  function processStringToken(tokenIndex: number, fontCtx: FontDecodingContext): void {
    const tok = tokens[tokenIndex]!;
    if (!tok.bytes) return;
    const codes = bytesToCodes(tok.bytes, fontCtx.codeByteLength);
    for (let cIdx = 0; cIdx < codes.length; cIdx++) {
      const code = codes[cIdx]!;
      const decoded = fontCtx.decodeCode(code).normalize("NFC");
      if (decoded.length === 0) {
        flushWord();
        continue;
      }

      // Check if all characters in this glyph's decoded string are word chars
      let allWordChars = true;
      let allOpChars = includeMathLogic;
      for (const ch of decoded) {
        if (!WORD_CHAR_RE.test(ch)) {
          allWordChars = false;
        }
        if (allOpChars && !MATH_LOGIC_OP_RE.test(ch)) {
          allOpChars = false;
        }
      }

      const occ: GlyphOccurrence = {
        streamId,
        tokenIndex,
        codeIndex: cIdx,
        fontKey: fontCtx.fontKey,
        codeByteLength: fontCtx.codeByteLength,
        code,
        text: decoded,
      };

      if (allWordChars) {
        if (currentKind === "op") flushWord();
        currentGlyphs.push(occ);
        currentWord += decoded;
        currentKind = "word";
      } else if (includeMathLogic && decoded === "%" && currentKind === "word" && /^\d+(?:[.,]\d+)?$/.test(currentWord)) {
        // Keep trailing '%' attached to numeric tokens (e.g. "70%")
        currentGlyphs.push(occ);
        currentWord += decoded;
        flushWord();
      } else if (allOpChars) {
        if (currentKind === "word") flushWord();
        currentGlyphs.push(occ);
        currentWord += decoded;
        currentKind = "op";
      } else {
        flushWord();
      }
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== "operator") continue;

    switch (tok.text) {
      case "q": {
        fontStack.push({ name: currentFontName, size: currentFontSize });
        break;
      }
      case "Q": {
        flushWord();
        const prev = fontStack.pop();
        currentFontName = prev?.name ?? null;
        currentFontSize = prev?.size ?? 12;
        break;
      }
      case "BT":
      case "ET":
      case "T*": {
        flushWord();
        lastTmX = null;
        lastTmY = null;
        break;
      }
      case "Td":
      case "TD": {
        // Syntax: tx ty Td
        if (i >= 2 && tokens[i - 2]!.kind === "number" && tokens[i - 1]!.kind === "number") {
          const tx = Number.parseFloat(tokens[i - 2]!.text);
          const ty = Number.parseFloat(tokens[i - 1]!.text);
          // Flush on vertical movement, backward jump, or wide horizontal gap (> 1.5x font size)
          if (Math.abs(ty) > 0.01 || tx < -0.5 || tx > currentFontSize * 1.5) {
            flushWord();
          }
        } else {
          flushWord();
        }
        break;
      }
      case "Tm": {
        // Syntax: a b c d e f Tm
        if (i >= 6 && tokens[i - 2]!.kind === "number" && tokens[i - 1]!.kind === "number") {
          const e = Number.parseFloat(tokens[i - 2]!.text);
          const f = Number.parseFloat(tokens[i - 1]!.text);
          if (
            lastTmY === null ||
            lastTmX === null ||
            Math.abs(f - lastTmY) > 0.01 ||
            e < lastTmX - 0.5 ||
            e - lastTmX > currentFontSize * 1.5
          ) {
            flushWord();
          }
          lastTmX = e;
          lastTmY = f;
        } else {
          flushWord();
          lastTmX = null;
          lastTmY = null;
        }
        break;
      }
      case "Tf": {
        // Syntax: /FontName size Tf
        if (i >= 2 && tokens[i - 2]!.kind === "name") {
          currentFontName = tokens[i - 2]!.text.slice(1); // strip leading '/'
          if (tokens[i - 1]!.kind === "number") {
            const sz = Math.abs(Number.parseFloat(tokens[i - 1]!.text));
            if (!Number.isNaN(sz) && sz > 0) {
              currentFontSize = sz;
            }
          }
        }
        flushWord();
        break;
      }
      case "'":
      case '"': {
        flushWord();
        if (!currentFontName) break;
        const fontCtx = resolveFont(currentFontName);
        if (!fontCtx) break;
        const strIdx = i - 1;
        if (strIdx >= 0) {
          const prev = tokens[strIdx]!;
          if (prev.kind === "literal_string" || prev.kind === "hex_string") {
            processStringToken(strIdx, fontCtx);
          }
        }
        break;
      }
      case "Tj": {
        if (!currentFontName) break;
        const fontCtx = resolveFont(currentFontName);
        if (!fontCtx) break;
        const strIdx = i - 1;
        if (strIdx >= 0) {
          const prev = tokens[strIdx]!;
          if (prev.kind === "literal_string" || prev.kind === "hex_string") {
            processStringToken(strIdx, fontCtx);
          }
        }
        break;
      }
      case "TJ": {
        if (!currentFontName) break;
        const fontCtx = resolveFont(currentFontName);
        if (!fontCtx) break;
        // Walk backwards from ']' to matching '['
        if (i >= 1 && tokens[i - 1]!.kind === "rbracket") {
          let openIdx = i - 2;
          while (openIdx >= 0 && tokens[openIdx]!.kind !== "lbracket") {
            openIdx--;
          }
          if (openIdx >= 0) {
            for (let j = openIdx + 1; j < i - 1; j++) {
              const item = tokens[j]!;
              if (item.kind === "literal_string" || item.kind === "hex_string") {
                processStringToken(j, fontCtx);
              } else if (item.kind === "number") {
                // Large negative kerning adjustment (e.g. -200 or less) acts as a word space;
                // small kerning adjustments are ignored so split words reconstruct cleanly.
                const kern = Number.parseFloat(item.text);
                if (!Number.isNaN(kern) && kern <= -200) {
                  flushWord();
                }
              }
            }
          }
        }
        break;
      }
      default:
        break;
    }
  }

  flushWord();
  return spans;
}

/**
 * Align a word's glyph occurrences with its replacement string to compute the
 * minimal set of glyph-level /ToUnicode replacements, leaving untouched prefix
 * and suffix glyphs completely unmodified.
 */
export function alignWordMutation(
  span: WordSpan,
  replacementWord: string
): GlyphReplacement[] {
  const glyphs = span.glyphs;
  if (glyphs.length === 0) return [];

  const normRep = replacementWord.normalize("NFC");
  let left = 0;
  let repStart = 0;

  // Strip common prefix
  while (left < glyphs.length) {
    const gText = glyphs[left]!.text;
    if (normRep.startsWith(gText, repStart)) {
      repStart += gText.length;
      left++;
    } else {
      break;
    }
  }

  let right = glyphs.length - 1;
  let repEnd = normRep.length;

  // Strip common suffix ONLY when no deletion is needed (equal or longer replacement).
  // For shorter replacements, keep the suffix so empty deletion mappings (<FEFF>)
  // always land at the trailing end of the word rather than creating a mid-word gap
  // that PDF extractors might interpret as a word space.
  const remainingOrigCount = glyphs.length - left;
  const remainingRepChars = Array.from(normRep.slice(repStart));
  if (remainingOrigCount <= remainingRepChars.length) {
    while (right >= left) {
      const gText = glyphs[right]!.text;
      if (repEnd - gText.length >= repStart && normRep.slice(repEnd - gText.length, repEnd) === gText) {
        repEnd -= gText.length;
        right--;
      } else {
        break;
      }
    }
  }

  // If pure insertion (all original glyphs matched prefix+suffix), borrow 1 glyph
  if (left > right) {
    const inserted = normRep.slice(repStart, repEnd);
    if (inserted.length === 0) return [];
    if (right + 1 < glyphs.length) {
      const target = glyphs[right + 1]!;
      return [{ occurrence: target, targetUnicode: inserted + target.text }];
    }
    const target = glyphs[left - 1]!;
    return [{ occurrence: target, targetUnicode: target.text + inserted }];
  }

  const midGlyphs = glyphs.slice(left, right + 1);
  const midRepChars = Array.from(normRep.slice(repStart, repEnd));
  const replacements: GlyphReplacement[] = [];

  if (midGlyphs.length === 1) {
    replacements.push({
      occurrence: midGlyphs[0]!,
      targetUnicode: midRepChars.join(""),
    });
    return replacements;
  }

  if (midGlyphs.length <= midRepChars.length) {
    for (let i = 0; i < midGlyphs.length - 1; i++) {
      replacements.push({
        occurrence: midGlyphs[i]!,
        targetUnicode: midRepChars[i]!,
      });
    }
    replacements.push({
      occurrence: midGlyphs[midGlyphs.length - 1]!,
      targetUnicode: midRepChars.slice(midGlyphs.length - 1).join(""),
    });
  } else {
    for (let i = 0; i < midRepChars.length; i++) {
      replacements.push({
        occurrence: midGlyphs[i]!,
        targetUnicode: midRepChars[i]!,
      });
    }
    for (let i = midRepChars.length; i < midGlyphs.length; i++) {
      replacements.push({
        occurrence: midGlyphs[i]!,
        targetUnicode: "",
      });
    }
  }

  return replacements;
}

/**
 * Rewrite only the patched string tokens in a PDF content stream, copying all
 * other bytes (including TJ kerning numbers, operators, whitespace) verbatim.
 */
export function rewriteContentStream(
  originalBytes: Uint8Array,
  tokens: ContentToken[],
  patchesByToken: Map<number, CodePatch[]>
): Uint8Array {
  if (patchesByToken.size === 0) {
    return originalBytes;
  }

  const sortedTokenIndices = Array.from(patchesByToken.keys()).sort((a, b) => a - b);
  const chunks: Uint8Array[] = [];
  let cursor = 0;

  for (const tokenIndex of sortedTokenIndices) {
    const tok = tokens[tokenIndex]!;
    const patches = patchesByToken.get(tokenIndex)!;
    if (!tok.bytes || patches.length === 0) continue;

    if (tok.start > cursor) {
      chunks.push(originalBytes.subarray(cursor, tok.start));
    }

    const mutatedBytes = new Uint8Array(tok.bytes);
    for (const patch of patches) {
      if (patch.codeByteLength === 1) {
        if (patch.codeIndex < mutatedBytes.length) {
          mutatedBytes[patch.codeIndex] = patch.newCode & 0xff;
        }
      } else {
        const bytePos = patch.codeIndex * 2;
        if (bytePos + 1 < mutatedBytes.length) {
          mutatedBytes[bytePos] = (patch.newCode >> 8) & 0xff;
          mutatedBytes[bytePos + 1] = patch.newCode & 0xff;
        }
      }
    }

    const encoded =
      tok.kind === "hex_string"
        ? encodeHexString(mutatedBytes)
        : encodeLiteralString(mutatedBytes);
    chunks.push(encoded);
    cursor = tok.end;
  }

  if (cursor < originalBytes.length) {
    chunks.push(originalBytes.subarray(cursor));
  }

  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  const result = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    result.set(c, offset);
    offset += c.length;
  }
  return result;
}
