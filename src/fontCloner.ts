import opentype from "opentype.js";
import { createPrng } from "./rules.js";

export interface CloneRequest {
  originalGid: number;
  targetUnicode: string;
}

export interface ClonedGlyphInfo {
  originalGid: number;
  targetUnicode: string;
  clonedGid: number;
  advanceWidth: number;
  /** Glyph name in the mutated font (used for Simple TrueType /Differences) */
  glyphName: string;
  /** Assigned PUA Unicode code point (used for Simple TrueType cmap lookup) */
  puaUnicode: number | undefined;
}

export interface FontCloneResult {
  fontBytes: Uint8Array;
  unitsPerEm: number;
  /** Key: `${originalGid}\0${targetUnicode}` -> ClonedGlyphInfo */
  clonedMap: Map<string, ClonedGlyphInfo>;
  originalNumGlyphs: number;
  newNumGlyphs: number;
}

export function cloneKey(originalGid: number, targetUnicode: string): string {
  return `${originalGid}\0${targetUnicode}`;
}

function computeSfntChecksum(data: Uint8Array): number {
  let sum = 0;
  const len = data.length;
  for (let i = 0; i < len; i += 4) {
    const b0 = data[i] ?? 0;
    const b1 = data[i + 1] ?? 0;
    const b2 = data[i + 2] ?? 0;
    const b3 = data[i + 3] ?? 0;
    const word = ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
    sum = (sum + word) >>> 0;
  }
  return sum;
}

/**
 * Subsetted TrueType fonts inside PDFs (e.g. from @pdf-lib/fontkit or Skia)
 * frequently omit optional tables (`name`, `cmap`) that opentype.js expects.
 * This injects minimal spec-compliant `name` and/or `cmap` tables when missing.
 */
function ensureRequiredSfntTables(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 12) return bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sfntVersion = view.getUint32(0, false);
  // TrueType sfntVersion is 0x00010000 or 'true' (0x74727565)
  if (sfntVersion !== 0x00010000 && sfntVersion !== 0x74727565) {
    return bytes;
  }

  const numTables = view.getUint16(4, false);
  if (bytes.length < 12 + numTables * 16) return bytes;

  interface TableRec {
    tag: string;
    checksum: number;
    data: Uint8Array;
  }

  const tables: TableRec[] = [];
  let hasName = false;
  let hasCmap = false;
  let hasPost = false;
  for (let i = 0; i < numTables; i++) {
    const recOff = 12 + i * 16;
    const tag = String.fromCharCode(
      bytes[recOff]!,
      bytes[recOff + 1]!,
      bytes[recOff + 2]!,
      bytes[recOff + 3]!
    );
    const checksum = view.getUint32(recOff + 4, false);
    const offset = view.getUint32(recOff + 8, false);
    const length = view.getUint32(recOff + 12, false);
    if (tag === "name") hasName = true;
    if (tag === "cmap") hasCmap = true;
    if (tag === "post") hasPost = true;
    if (offset + length <= bytes.length) {
      tables.push({
        tag,
        checksum,
        data: bytes.subarray(offset, offset + length),
      });
    }
  }

  if (hasName && hasCmap && hasPost) return bytes;

  if (!hasName) {
    // Minimal valid SFNT `name` table: format=0, count=0, stringOffset=6
    const emptyName = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x00, 0x06]);
    tables.push({
      tag: "name",
      checksum: computeSfntChecksum(emptyName),
      data: emptyName,
    });
  }

  if (!hasPost) {
    // Minimal valid SFNT `post` table: version 3.0 (32 bytes, no PS glyph names)
    const emptyPost = new Uint8Array(32);
    const pv = new DataView(emptyPost.buffer);
    pv.setUint32(0, 0x00030000, false);
    tables.push({
      tag: "post",
      checksum: computeSfntChecksum(emptyPost),
      data: emptyPost,
    });
  }

  if (!hasCmap) {
    // Minimal valid SFNT `cmap` table: 1 Windows Unicode BMP format-4 subtable with sentinel 0xFFFF
    const emptyCmap = new Uint8Array(36);
    const cv = new DataView(emptyCmap.buffer);
    cv.setUint16(0, 0, false); // version
    cv.setUint16(2, 1, false); // numTables
    cv.setUint16(4, 3, false); // platformID = Windows
    cv.setUint16(6, 1, false); // encodingID = Unicode BMP
    cv.setUint32(8, 12, false); // subtable offset
    cv.setUint16(12, 4, false); // format 4
    cv.setUint16(14, 24, false); // length
    cv.setUint16(16, 0, false); // language
    cv.setUint16(18, 2, false); // segCountX2
    cv.setUint16(20, 2, false); // searchRange
    cv.setUint16(22, 0, false); // entrySelector
    cv.setUint16(24, 0, false); // rangeShift
    cv.setUint16(26, 0xffff, false); // endCode[0]
    cv.setUint16(28, 0, false); // reservedPad
    cv.setUint16(30, 0xffff, false); // startCode[0]
    cv.setUint16(32, 1, false); // idDelta[0]
    cv.setUint16(34, 0, false); // idRangeOffset[0]
    tables.push({
      tag: "cmap",
      checksum: computeSfntChecksum(emptyCmap),
      data: emptyCmap,
    });
  }

  tables.sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));

  const newNumTables = tables.length;
  let maxPowerOf2 = 1;
  let entrySelector = 0;
  while (maxPowerOf2 * 2 <= newNumTables) {
    maxPowerOf2 *= 2;
    entrySelector++;
  }
  const searchRange = maxPowerOf2 * 16;
  const rangeShift = newNumTables * 16 - searchRange;

  const headerSize = 12 + newNumTables * 16;
  let totalSize = headerSize;
  for (const t of tables) {
    totalSize += (t.data.length + 3) & ~3;
  }

  const out = new Uint8Array(totalSize);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, sfntVersion, false);
  outView.setUint16(4, newNumTables, false);
  outView.setUint16(6, searchRange, false);
  outView.setUint16(8, entrySelector, false);
  outView.setUint16(10, rangeShift, false);

  let dataCursor = headerSize;
  for (let i = 0; i < newNumTables; i++) {
    const t = tables[i]!;
    const recOff = 12 + i * 16;
    out[recOff] = t.tag.charCodeAt(0);
    out[recOff + 1] = t.tag.charCodeAt(1);
    out[recOff + 2] = t.tag.charCodeAt(2);
    out[recOff + 3] = t.tag.charCodeAt(3);
    outView.setUint32(recOff + 4, t.checksum, false);
    outView.setUint32(recOff + 8, dataCursor, false);
    outView.setUint32(recOff + 12, t.data.length, false);
    out.set(t.data, dataCursor);
    dataCursor += (t.data.length + 3) & ~3;
  }

  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const normalized = ensureRequiredSfntTables(bytes);
  const copy = new Uint8Array(normalized.byteLength);
  copy.set(normalized);
  return copy.buffer;
}

function getValidName(font: opentype.Font, field: "fontFamily" | "fontSubfamily", fallback: string): string {
  const names = font.names as unknown as Record<string, Record<string, string> | undefined> | undefined;
  const entry = names?.[field];
  if (entry) {
    const en = entry["en"];
    if (en && en.trim().length > 0) return en.trim();
    const first = Object.values(entry).find((v) => typeof v === "string" && v.trim().length > 0);
    if (first) return first.trim();
  }
  return fallback;
}

/**
 * Clones requested glyphs verbatim (exact vector paths and advance widths,
 * zero coordinate modification) into new GID slots using a seeded PRNG to
 * randomize slot allocation, and returns the updated TrueType font binary.
 */
export function cloneFontGlyphs(
  fontFile2Bytes: Uint8Array,
  requests: CloneRequest[],
  options: {
    seed: number;
    assignPuaUnicodes?: boolean;
  }
): FontCloneResult {
  const font = opentype.parse(toArrayBuffer(fontFile2Bytes));
  const originalNumGlyphs = font.glyphs.length;
  const unitsPerEm = font.unitsPerEm || 1000;

  // Deduplicate requests by (originalGid, targetUnicode)
  const uniqueRequests: CloneRequest[] = [];
  const seenKeys = new Set<string>();
  for (const req of requests) {
    if (req.originalGid < 0 || req.originalGid >= originalNumGlyphs) {
      continue;
    }
    const key = cloneKey(req.originalGid, req.targetUnicode);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      uniqueRequests.push(req);
    }
  }

  const clonedMap = new Map<string, ClonedGlyphInfo>();
  if (uniqueRequests.length === 0) {
    return {
      fontBytes: fontFile2Bytes,
      unitsPerEm,
      clonedMap,
      originalNumGlyphs,
      newNumGlyphs: originalNumGlyphs,
    };
  }

  // Collect all existing glyphs verbatim, ensuring valid glyph names for SFNT export
  const existingGlyphs: opentype.Glyph[] = [];
  const usedUnicodes = new Set<number>();
  for (let i = 0; i < originalNumGlyphs; i++) {
    const g = font.glyphs.get(i);
    if (!g.name) {
      g.name = i === 0 ? ".notdef" : `g${i}`;
    }
    existingGlyphs.push(g);
    if (typeof g.unicode === "number") {
      usedUnicodes.add(g.unicode);
    }
    if (Array.isArray(g.unicodes)) {
      for (const u of g.unicodes) {
        usedUnicodes.add(u);
      }
    }
  }

  // Use seeded PRNG to vary allocated GID slots across seeds
  const prng = createPrng(options.seed);
  const padCount = prng.nextInt(1, 24);
  const totalNewSlots = uniqueRequests.length + padCount;
  const slotOffsets: number[] = [];
  for (let i = 0; i < totalNewSlots; i++) {
    slotOffsets.push(i);
  }
  const shuffledOffsets = prng.shuffle(slotOffsets);

  // Prepare new slots array (filled initially with valid empty padding glyphs)
  const newSlots: opentype.Glyph[] = new Array(totalNewSlots);
  for (let i = 0; i < totalNewSlots; i++) {
    const gid = originalNumGlyphs + i;
    newSlots[i] = new opentype.Glyph({
      name: `g_pad_${gid}`,
      advanceWidth: 0,
      path: new opentype.Path(),
    });
  }

  // Helper to allocate an unused PUA code point for Simple TrueType fonts
  let nextPua = 0xe000 + prng.nextInt(0, 256);
  function allocPua(): number {
    while (usedUnicodes.has(nextPua) && nextPua < 0xf8ff) {
      nextPua++;
    }
    const chosen = nextPua++;
    usedUnicodes.add(chosen);
    return chosen;
  }

  for (let r = 0; r < uniqueRequests.length; r++) {
    const req = uniqueRequests[r]!;
    const src = font.glyphs.get(req.originalGid);
    const slotOffset = shuffledOffsets[r]!;
    const clonedGid = originalNumGlyphs + slotOffset;

    // Verbatim path clone — zero coordinate modification
    const clonedPath = new opentype.Path();
    clonedPath.unitsPerEm = src.path.unitsPerEm ?? unitsPerEm;
    clonedPath.commands = src.path.commands.map((cmd) => ({ ...cmd }));

    const puaUnicode = options.assignPuaUnicodes ? allocPua() : undefined;
    const glyphName =
      puaUnicode !== undefined
        ? `uni${puaUnicode.toString(16).toUpperCase().padStart(4, "0")}`
        : `g_c_${clonedGid}`;

    const glyphOptions: opentype.GlyphOptions = {
      name: glyphName,
      advanceWidth: src.advanceWidth ?? 0,
      path: clonedPath,
    };
    if (puaUnicode !== undefined) {
      glyphOptions.unicode = puaUnicode;
    }

    const clonedGlyph = new opentype.Glyph(glyphOptions);
    if (typeof src.leftSideBearing === "number") {
      clonedGlyph.leftSideBearing = src.leftSideBearing;
    }

    newSlots[slotOffset] = clonedGlyph;

    clonedMap.set(cloneKey(req.originalGid, req.targetUnicode), {
      originalGid: req.originalGid,
      targetUnicode: req.targetUnicode,
      clonedGid,
      advanceWidth: src.advanceWidth ?? 0,
      glyphName,
      puaUnicode,
    });
  }

  const allGlyphs = [...existingGlyphs, ...newSlots];
  const familyName = getValidName(font, "fontFamily", "EmbeddedSubset");
  const styleName = getValidName(font, "fontSubfamily", "Regular");

  const rebuiltFont = new opentype.Font({
    familyName,
    styleName,
    unitsPerEm,
    ascender: font.ascender || Math.round(unitsPerEm * 0.8),
    descender: font.descender || -Math.round(unitsPerEm * 0.2),
    glyphs: allGlyphs,
  });

  const arrayBuffer = rebuiltFont.toArrayBuffer();
  return {
    fontBytes: new Uint8Array(arrayBuffer),
    unitsPerEm,
    clonedMap,
    originalNumGlyphs,
    newNumGlyphs: allGlyphs.length,
  };
}

/**
 * Helper to look up a glyph's GID in an embedded TrueType font by Unicode code point.
 */
export function lookupGidByUnicode(fontFile2Bytes: Uint8Array, codePoint: number): number | null {
  try {
    const font = opentype.parse(toArrayBuffer(fontFile2Bytes));
    const idx = font.charToGlyphIndex(String.fromCodePoint(codePoint));
    return idx > 0 ? idx : null;
  } catch {
    return null;
  }
}

/**
 * Helper to look up a glyph's GID in an embedded TrueType font by glyph name.
 */
export function lookupGidByName(fontFile2Bytes: Uint8Array, name: string): number | null {
  try {
    const font = opentype.parse(toArrayBuffer(fontFile2Bytes));
    for (let i = 0; i < font.glyphs.length; i++) {
      const g = font.glyphs.get(i);
      if (g.name === name) return i;
    }
    return null;
  } catch {
    return null;
  }
}
