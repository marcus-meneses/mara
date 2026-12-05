import crypto from "node:crypto";
import zlib from "node:zlib";
import {
  PDFArray,
  PDFContext,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRawStream,
  PDFRef,
  PDFStream,
  decodePDFRawStream,
} from "pdf-lib";
import {
  LangOption,
  PlannedMutation,
  SupportedLang,
  createPrng,
  detectLanguage,
  loadLexicon,
  planMutations,
} from "./rules.js";
import {
  CloneRequest,
  cloneFontGlyphs,
  cloneKey,
  lookupGidByName,
  lookupGidByUnicode,
} from "./fontCloner.js";
import { parseToUnicodeCMap, patchToUnicodeCMap } from "./cmapPatcher.js";
import {
  CodePatch,
  ContentToken,
  FontDecodingContext,
  GlyphReplacement,
  WordSpan,
  alignWordMutation,
  extractWordSpans,
  rewriteContentStream,
  tokenizeContentStream,
} from "./streamRewriter.js";

export interface MaraOptions {
  lang?: LangOption;
  rate?: number;
  seed?: number;
  driftNumbers?: boolean;
  poison?: boolean;
  scramble?: boolean;
  dryRun?: boolean;
  onWarning?: (message: string) => void;
}

export interface MaraResult {
  detectedLang: SupportedLang;
  seed: number;
  totalTokens: number;
  plannedMutations: PlannedMutation[];
  appliedMutations: number;
  allocatedGids: number[];
  warnings: string[];
  outputBytes: Uint8Array | null;
}

interface SupportedFontRecord {
  kind: "type0-identity-h" | "simple-truetype" | "type3";
  fontKey: string;
  baseFontName: string;
  fontDict: PDFDict;
  descendantDict?: PDFDict;
  fontDescriptor?: PDFDict;
  fontFile2Ref?: PDFRef;
  fontFile2Bytes?: Uint8Array;
  charProcsDict?: PDFDict;
  encodingCodeToName?: Map<number, string>;
  toUnicodeRef: PDFRef | null;
  toUnicodeText: string | null;
  toUnicodeMap: Map<number, string>;
  codeByteLength: 1 | 2;
  /** For Type0 with stream CIDToGIDMap, maps CID -> GID; null means Identity */
  cidToGidMap: Map<number, number> | null;
  /** Existing widths map (code -> width in 1000-unit glyph space) */
  widthsMap: Map<number, number>;
  defaultWidth: number;
  /** Used 1-byte codes for simple / Type3 fonts */
  usedCodes: Set<number>;
}

interface StreamRecord {
  streamId: string;
  streamRef: PDFRef;
  streamObj: PDFStream;
  resourcesDict: PDFDict;
  rawBytes: Uint8Array;
  tokens: ContentToken[];
}

function readStreamBytes(stream: PDFStream): Uint8Array {
  if (stream instanceof PDFRawStream) {
    return decodePDFRawStream(stream).decode();
  }
  return stream.getContents();
}

function createFlateStream(context: PDFContext, data: Uint8Array, extraEntries?: Record<string, PDFObject>): PDFRawStream {
  const compressed = zlib.deflateSync(data);
  const dict = context.obj({
    Filter: PDFName.of("FlateDecode"),
    Length: PDFNumber.of(compressed.length),
  });
  if (extraEntries) {
    for (const [k, v] of Object.entries(extraEntries)) {
      dict.set(PDFName.of(k), v);
    }
  }
  return PDFRawStream.of(dict, compressed);
}

function resolveDict(context: PDFContext, obj: PDFObject | undefined): PDFDict | null {
  if (!obj) return null;
  const looked = context.lookup(obj);
  return looked instanceof PDFDict ? looked : null;
}

function resolveArray(context: PDFContext, obj: PDFObject | undefined): PDFArray | null {
  if (!obj) return null;
  const looked = context.lookup(obj);
  return looked instanceof PDFArray ? looked : null;
}

function resolveStream(context: PDFContext, obj: PDFObject | undefined): { ref: PDFRef | null; stream: PDFStream } | null {
  if (!obj) return null;
  if (obj instanceof PDFRef) {
    const looked = context.lookup(obj);
    if (looked instanceof PDFStream) {
      return { ref: obj, stream: looked };
    }
    return null;
  }
  if (obj instanceof PDFStream) {
    return { ref: null, stream: obj };
  }
  return null;
}

function parseCidWidths(context: PDFContext, cidFontDict: PDFDict): { widths: Map<number, number>; defaultWidth: number } {
  const widths = new Map<number, number>();
  const dwObj = context.lookup(cidFontDict.get(PDFName.of("DW")));
  const defaultWidth = dwObj instanceof PDFNumber ? dwObj.asNumber() : 1000;

  const wArr = resolveArray(context, cidFontDict.get(PDFName.of("W")));
  if (!wArr) return { widths, defaultWidth };

  let i = 0;
  while (i + 1 < wArr.size()) {
    const firstObj = context.lookup(wArr.get(i));
    const secondObj = context.lookup(wArr.get(i + 1));
    if (!(firstObj instanceof PDFNumber)) {
      i++;
      continue;
    }
    const startCid = firstObj.asNumber();
    if (secondObj instanceof PDFArray) {
      for (let j = 0; j < secondObj.size(); j++) {
        const w = context.lookup(secondObj.get(j));
        if (w instanceof PDFNumber) {
          widths.set(startCid + j, w.asNumber());
        }
      }
      i += 2;
    } else if (secondObj instanceof PDFNumber && i + 2 < wArr.size()) {
      const endCid = secondObj.asNumber();
      const wObj = context.lookup(wArr.get(i + 2));
      if (wObj instanceof PDFNumber) {
        const val = wObj.asNumber();
        for (let cid = startCid; cid <= endCid; cid++) {
          widths.set(cid, val);
        }
      }
      i += 3;
    } else {
      i++;
    }
  }

  return { widths, defaultWidth };
}

const AGL_FALLBACK: Record<string, string> = {
  space: " ",
  exclam: "!",
  quotedbl: '"',
  numbersign: "#",
  dollar: "$",
  percent: "%",
  ampersand: "&",
  quotesingle: "'",
  parenleft: "(",
  parenright: ")",
  asterisk: "*",
  plus: "+",
  comma: ",",
  hyphen: "-",
  minus: "-",
  period: ".",
  slash: "/",
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  colon: ":",
  semicolon: ";",
  less: "<",
  equal: "=",
  greater: ">",
  question: "?",
  at: "@",
  aacute: "á",
  Aacute: "Á",
  agrave: "à",
  Agrave: "À",
  acircumflex: "â",
  Acircumflex: "Â",
  atilde: "ã",
  Atilde: "Ã",
  eacute: "é",
  Eacute: "É",
  ecircumflex: "ê",
  Ecircumflex: "Ê",
  iacute: "í",
  Iacute: "Í",
  oacute: "ó",
  Oacute: "Ó",
  ocircumflex: "ô",
  Ocircumflex: "Ô",
  otilde: "õ",
  Otilde: "Õ",
  uacute: "ú",
  Uacute: "Ú",
  ccedilla: "ç",
  Ccedilla: "Ç",
  fi: "fi",
  fl: "fl",
};

function glyphNameToUnicode(name: string): string | null {
  if (name.length === 1) return name;
  if (name in AGL_FALLBACK) return AGL_FALLBACK[name]!;
  const uniMatch = /^uni([0-9A-Fa-f]{4})$/.exec(name);
  if (uniMatch) {
    return String.fromCharCode(Number.parseInt(uniMatch[1]!, 16));
  }
  return null;
}

function parseEncodingDifferences(context: PDFContext, fontDict: PDFDict): Map<number, string> {
  const map = new Map<number, string>();
  const encDict = resolveDict(context, fontDict.get(PDFName.of("Encoding")));
  if (!encDict) return map;
  const diffArr = resolveArray(context, encDict.get(PDFName.of("Differences")));
  if (!diffArr) return map;

  let currentCode = 0;
  for (let i = 0; i < diffArr.size(); i++) {
    const item = context.lookup(diffArr.get(i));
    if (item instanceof PDFNumber) {
      currentCode = item.asNumber();
    } else if (item instanceof PDFName) {
      map.set(currentCode, item.decodeText());
      currentCode++;
    }
  }
  return map;
}

function parseSimpleWidths(context: PDFContext, fontDict: PDFDict): Map<number, number> {
  const widths = new Map<number, number>();
  const firstCharObj = context.lookup(fontDict.get(PDFName.of("FirstChar")));
  const widthsArr = resolveArray(context, fontDict.get(PDFName.of("Widths")));
  if (!(firstCharObj instanceof PDFNumber) || !widthsArr) return widths;

  const firstChar = firstCharObj.asNumber();
  for (let i = 0; i < widthsArr.size(); i++) {
    const w = context.lookup(widthsArr.get(i));
    if (w instanceof PDFNumber) {
      widths.set(firstChar + i, w.asNumber());
    }
  }
  return widths;
}

/**
 * Inspect a PDF font dictionary and return a SupportedFontRecord if it is an
 * embedded TrueType font (Type0 Identity-H or Simple TrueType), or null with a
 * warning if it is unsupported (Base-14, CFF/Type1, unembedded, etc.).
 */
function inspectFont(
  context: PDFContext,
  fontRef: PDFRef,
  fontDict: PDFDict,
  warn: (msg: string) => void
): SupportedFontRecord | null {
  const fontKey = fontRef.toString();
  const subtypeObj = context.lookup(fontDict.get(PDFName.of("Subtype")));
  const subtype = subtypeObj instanceof PDFName ? subtypeObj.decodeText() : "Unknown";
  const baseFontObj = context.lookup(fontDict.get(PDFName.of("BaseFont")));
  const baseFontName = baseFontObj instanceof PDFName ? baseFontObj.decodeText() : fontKey;

  // Read /ToUnicode if present
  const toUnicodeResolved = resolveStream(context, fontDict.get(PDFName.of("ToUnicode")));
  let toUnicodeText: string | null = null;
  let toUnicodeMap = new Map<number, string>();
  if (toUnicodeResolved) {
    const bytes = readStreamBytes(toUnicodeResolved.stream);
    toUnicodeText = new TextDecoder("latin1").decode(bytes);
    const parsed = parseToUnicodeCMap(toUnicodeText);
    toUnicodeMap = parsed.mappings;
  }

  if (subtype === "Type0") {
    const encObj = context.lookup(fontDict.get(PDFName.of("Encoding")));
    const encName = encObj instanceof PDFName ? encObj.decodeText() : null;
    if (encName !== "Identity-H") {
      warn(`Skipping unsupported Type0 font "${baseFontName}" (Encoding: ${encName ?? "custom"}, only Identity-H is supported in v1).`);
      return null;
    }

    const descendants = resolveArray(context, fontDict.get(PDFName.of("DescendantFonts")));
    const descDict = descendants && descendants.size() > 0 ? resolveDict(context, descendants.get(0)) : null;
    if (!descDict) {
      warn(`Skipping Type0 font "${baseFontName}" (missing DescendantFonts).`);
      return null;
    }

    const descSubtypeObj = context.lookup(descDict.get(PDFName.of("Subtype")));
    const descSubtype = descSubtypeObj instanceof PDFName ? descSubtypeObj.decodeText() : "Unknown";
    if (descSubtype !== "CIDFontType2") {
      warn(`Skipping unsupported Type0 CID font "${baseFontName}" (Descendant Subtype: ${descSubtype}, CFF/Type1 not supported in v1).`);
      return null;
    }

    const descriptor = resolveDict(context, descDict.get(PDFName.of("FontDescriptor")));
    if (!descriptor) {
      warn(`Skipping unembedded Type0 font "${baseFontName}" (missing FontDescriptor).`);
      return null;
    }

    const fontFile2RefObj = descriptor.get(PDFName.of("FontFile2"));
    const fontFile2Resolved = resolveStream(context, fontFile2RefObj);
    if (!fontFile2Resolved || !fontFile2Resolved.ref) {
      warn(`Skipping font "${baseFontName}" (no embedded FontFile2 TrueType stream found).`);
      return null;
    }

    // Check CIDToGIDMap
    let cidToGidMap: Map<number, number> | null = null;
    const cidMapObj = descDict.get(PDFName.of("CIDToGIDMap"));
    if (cidMapObj) {
      const looked = context.lookup(cidMapObj);
      if (looked instanceof PDFName && looked.decodeText() === "Identity") {
        cidToGidMap = null;
      } else if (looked instanceof PDFStream) {
        const mapBytes = readStreamBytes(looked);
        cidToGidMap = new Map<number, number>();
        for (let cid = 0; cid * 2 + 1 < mapBytes.length; cid++) {
          const gid = (mapBytes[cid * 2]! << 8) | mapBytes[cid * 2 + 1]!;
          if (gid > 0) cidToGidMap.set(cid, gid);
        }
        warn(`Skipping Type0 font "${baseFontName}" with custom stream CIDToGIDMap (only Identity CIDToGIDMap is supported in v1).`);
        return null;
      }
    }

    const { widths, defaultWidth } = parseCidWidths(context, descDict);

    return {
      kind: "type0-identity-h",
      fontKey,
      baseFontName,
      fontDict,
      descendantDict: descDict,
      fontDescriptor: descriptor,
      fontFile2Ref: fontFile2Resolved.ref,
      fontFile2Bytes: readStreamBytes(fontFile2Resolved.stream),
      toUnicodeRef: toUnicodeResolved?.ref ?? null,
      toUnicodeText,
      toUnicodeMap,
      codeByteLength: 2,
      cidToGidMap,
      widthsMap: widths,
      defaultWidth,
      usedCodes: new Set<number>(),
    };
  }

  if (subtype === "TrueType") {
    const descriptor = resolveDict(context, fontDict.get(PDFName.of("FontDescriptor")));
    if (!descriptor) {
      warn(`Skipping unembedded TrueType font "${baseFontName}" (missing FontDescriptor).`);
      return null;
    }

    const fontFile2RefObj = descriptor.get(PDFName.of("FontFile2"));
    const fontFile2Resolved = resolveStream(context, fontFile2RefObj);
    if (!fontFile2Resolved || !fontFile2Resolved.ref) {
      warn(`Skipping unembedded TrueType font "${baseFontName}" (no FontFile2 stream).`);
      return null;
    }

    // Build fallback ASCII/Latin-1 map if /ToUnicode is absent
    if (toUnicodeMap.size === 0) {
      for (let c = 0x20; c <= 0xff; c++) {
        toUnicodeMap.set(c, String.fromCharCode(c));
      }
    }

    const widthsMap = parseSimpleWidths(context, fontDict);

    return {
      kind: "simple-truetype",
      fontKey,
      baseFontName,
      fontDict,
      fontDescriptor: descriptor,
      fontFile2Ref: fontFile2Resolved.ref,
      fontFile2Bytes: readStreamBytes(fontFile2Resolved.stream),
      toUnicodeRef: toUnicodeResolved?.ref ?? null,
      toUnicodeText,
      toUnicodeMap,
      codeByteLength: 1,
      cidToGidMap: null,
      widthsMap,
      defaultWidth: 500,
      usedCodes: new Set<number>(),
    };
  }

  if (subtype === "Type3") {
    const charProcsDict = resolveDict(context, fontDict.get(PDFName.of("CharProcs")));
    if (!charProcsDict) {
      warn(`Skipping Type3 font "${baseFontName}" (missing CharProcs dictionary).`);
      return null;
    }

    const encodingCodeToName = parseEncodingDifferences(context, fontDict);
    if (toUnicodeMap.size === 0) {
      for (const [code, gName] of encodingCodeToName.entries()) {
        const mapped = glyphNameToUnicode(gName);
        if (mapped) {
          toUnicodeMap.set(code, mapped);
        }
      }
    }

    if (toUnicodeMap.size === 0) {
      warn(`Skipping Type3 font "${baseFontName}" (no /ToUnicode CMap and unmapped custom glyph names).`);
      return null;
    }

    const usedCodes = new Set<number>();
    for (const c of encodingCodeToName.keys()) usedCodes.add(c);
    for (const c of toUnicodeMap.keys()) usedCodes.add(c);

    const widthsMap = parseSimpleWidths(context, fontDict);

    return {
      kind: "type3",
      fontKey,
      baseFontName,
      fontDict,
      charProcsDict,
      encodingCodeToName,
      toUnicodeRef: toUnicodeResolved?.ref ?? null,
      toUnicodeText,
      toUnicodeMap,
      codeByteLength: 1,
      cidToGidMap: null,
      widthsMap,
      defaultWidth: 500,
      usedCodes,
    };
  }

  // Base-14, Type1, CFF, etc.
  warn(`Skipping unsupported font "${baseFontName}" (Subtype: ${subtype}; only embedded TrueType, Type0 Identity-H, and Type3 supported).`);
  return null;
}

/**
 * Snapshot Info dict entries so pdf-lib never overwrites /Producer, /Creator, etc.
 */
function snapshotInfoDict(context: PDFContext): Map<PDFName, PDFObject> | null {
  const infoRef = context.trailerInfo.Info;
  if (!infoRef) return null;
  const infoObj = context.lookup(infoRef);
  if (!(infoObj instanceof PDFDict)) return null;
  const snap = new Map<PDFName, PDFObject>();
  for (const [k, v] of infoObj.entries()) {
    snap.set(k, v);
  }
  return snap;
}

function restoreInfoDict(context: PDFContext, snap: Map<PDFName, PDFObject> | null): void {
  if (!snap) return;
  const infoRef = context.trailerInfo.Info;
  if (!infoRef) return;
  const infoObj = context.lookup(infoRef);
  if (!(infoObj instanceof PDFDict)) return;
  for (const [k] of infoObj.entries()) {
    if (!snap.has(k)) {
      infoObj.delete(k);
    }
  }
  for (const [k, v] of snap.entries()) {
    infoObj.set(k, v);
  }
}

/**
 * Core processing pipeline for `mara`.
 */
export async function processPdf(inputBytes: Uint8Array, options: MaraOptions = {}): Promise<MaraResult> {
  const poison = options.poison ?? false;
  const rate = options.rate ?? (poison ? 0.2 : 0.04);
  const langOption: LangOption = options.lang ?? "auto";
  const driftNumbers = options.driftNumbers ?? false;
  const scramble = options.scramble ?? false;
  const dryRun = options.dryRun ?? false;
  const seed =
    options.seed !== undefined
      ? options.seed >>> 0
      : crypto.randomBytes(4).readUInt32BE(0);

  const warnings: string[] = [];
  const warnedFonts = new Set<string>();
  const warn = (msg: string): void => {
    if (!warnedFonts.has(msg)) {
      warnedFonts.add(msg);
      warnings.push(msg);
      options.onWarning?.(msg);
    }
  };

  const pdfDoc = await PDFDocument.load(inputBytes, {
    updateMetadata: false,
    ignoreEncryption: false,
  });
  const context = pdfDoc.context;
  const infoSnapshot = snapshotInfoDict(context);

  const supportedFonts = new Map<string, SupportedFontRecord>();
  const inspectedRefs = new Set<string>();
  const streamRecords: StreamRecord[] = [];
  const visitedStreamRefs = new Set<string>();

  function collectFontsFromResources(resourcesDict: PDFDict): Map<string, SupportedFontRecord> {
    const resourceFontMap = new Map<string, SupportedFontRecord>();
    const fontTable = resolveDict(context, resourcesDict.get(PDFName.of("Font")));
    if (!fontTable) return resourceFontMap;

    for (const [nameKey, val] of fontTable.entries()) {
      const resourceName = nameKey.decodeText();
      if (!(val instanceof PDFRef)) continue;
      const key = val.toString();

      if (!inspectedRefs.has(key)) {
        inspectedRefs.add(key);
        const fontDict = resolveDict(context, val);
        if (fontDict) {
          const rec = inspectFont(context, val, fontDict, warn);
          if (rec) {
            supportedFonts.set(key, rec);
          }
        }
      }

      const supported = supportedFonts.get(key);
      if (supported) {
        resourceFontMap.set(resourceName, supported);
      }
    }

    return resourceFontMap;
  }

  function collectFormXObjects(resourcesDict: PDFDict): void {
    const xObjTable = resolveDict(context, resourcesDict.get(PDFName.of("XObject")));
    if (!xObjTable) return;

    for (const [, val] of xObjTable.entries()) {
      if (!(val instanceof PDFRef)) continue;
      const refStr = val.toString();
      if (visitedStreamRefs.has(refStr)) continue;

      const obj = context.lookup(val);
      if (!(obj instanceof PDFStream)) continue;
      const subtype = context.lookup(obj.dict.get(PDFName.of("Subtype")));
      if (!(subtype instanceof PDFName) || subtype.decodeText() !== "Form") continue;

      visitedStreamRefs.add(refStr);
      const formRes = resolveDict(context, obj.dict.get(PDFName.of("Resources"))) ?? resourcesDict;
      collectFontsFromResources(formRes);

      const rawBytes = readStreamBytes(obj);
      const tokens = tokenizeContentStream(rawBytes);
      streamRecords.push({
        streamId: `xobj:${refStr}`,
        streamRef: val,
        streamObj: obj,
        resourcesDict: formRes,
        rawBytes,
        tokens,
      });

      // Recurse into nested Form XObjects
      collectFormXObjects(formRes);
    }
  }

  // Walk all pages and collect content streams + Form XObjects
  const pages = pdfDoc.getPages();
  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const page = pages[pIdx]!;
    const resources = resolveDict(context, page.node.get(PDFName.of("Resources")));
    if (!resources) continue;

    collectFontsFromResources(resources);

    const contentsObj = page.node.get(PDFName.of("Contents"));
    const contentRefs: PDFRef[] = [];
    if (contentsObj instanceof PDFRef) {
      const looked = context.lookup(contentsObj);
      if (looked instanceof PDFArray) {
        for (let i = 0; i < looked.size(); i++) {
          const item = looked.get(i);
          if (item instanceof PDFRef) contentRefs.push(item);
        }
      } else if (looked instanceof PDFStream) {
        contentRefs.push(contentsObj);
      }
    } else if (contentsObj instanceof PDFArray) {
      for (let i = 0; i < contentsObj.size(); i++) {
        const item = contentsObj.get(i);
        if (item instanceof PDFRef) contentRefs.push(item);
      }
    }

    for (const ref of contentRefs) {
      const refStr = ref.toString();
      if (visitedStreamRefs.has(refStr)) continue;
      const obj = context.lookup(ref);
      if (!(obj instanceof PDFStream)) continue;

      visitedStreamRefs.add(refStr);
      const rawBytes = readStreamBytes(obj);
      const tokens = tokenizeContentStream(rawBytes);
      streamRecords.push({
        streamId: `page:${pIdx}:${refStr}`,
        streamRef: ref,
        streamObj: obj,
        resourcesDict: resources,
        rawBytes,
        tokens,
      });
    }

    collectFormXObjects(resources);
  }

  // Extract all word spans across all streams
  const allWordSpans: WordSpan[] = [];
  for (const sRec of streamRecords) {
    const resourceFontMap = collectFontsFromResources(sRec.resourcesDict);
    const resolveFont = (resourceName: string): FontDecodingContext | null => {
      const fRec = resourceFontMap.get(resourceName);
      if (!fRec) return null;
      return {
        fontKey: fRec.fontKey,
        codeByteLength: fRec.codeByteLength,
        decodeCode: (code: number) => {
          fRec.usedCodes.add(code);
          return fRec.toUnicodeMap.get(code) ?? "";
        },
      };
    };

    const spans = extractWordSpans(sRec.streamId, sRec.tokens, resolveFont, {
      includeMathLogic: poison,
    });
    allWordSpans.push(...spans);
  }

  const allTokens = allWordSpans.map((s) => s.word);

  // Detect or select language
  const detectedLang: SupportedLang =
    langOption === "auto" ? detectLanguage(allTokens) : langOption;
  const lexicon = loadLexicon(detectedLang);

  // Full /ToUnicode scramble mode: remap every non-whitespace glyph mapping in
  // every supported font to a seeded-random character without altering visual rendering.
  if (scramble) {
    const scramblePrng = createPrng(seed ^ 0x517cc1b7);
    const LOWER = "abcdefghijklmnopqrstuvwxyz";
    const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const DIGITS = "0123456789";
    const scrambleChar = (ch: string): string => {
      if (/\s/.test(ch)) return ch;
      let pool = LOWER;
      if (/[0-9]/.test(ch)) pool = DIGITS;
      else if (ch === ch.toLocaleUpperCase() && ch !== ch.toLocaleLowerCase()) pool = UPPER;
      let pick = pool[scramblePrng.nextInt(0, pool.length - 1)]!;
      if (pick === ch) {
        pick = pool[(pool.indexOf(pick) + 1) % pool.length]!;
      }
      return pick;
    };

    let remappedEntries = 0;
    const scrambledAllocated: number[] = [];

    if (!dryRun) {
      for (const fontRec of supportedFonts.values()) {
        if (fontRec.toUnicodeMap.size === 0) continue;
        const scrambledMap = new Map<number, string>();
        for (const [code, text] of fontRec.toUnicodeMap.entries()) {
          if (!text || /^\s+$/.test(text)) {
            scrambledMap.set(code, text);
            continue;
          }
          const scrambledText = Array.from(text).map(scrambleChar).join("");
          scrambledMap.set(code, scrambledText);
          remappedEntries++;
          scrambledAllocated.push(code);
        }

        const patchedCMapText = patchToUnicodeCMap(
          fontRec.toUnicodeText,
          scrambledMap,
          fontRec.codeByteLength
        );
        const cmapBytes = new TextEncoder().encode(patchedCMapText);
        const newCMapStream = createFlateStream(context, cmapBytes);
        if (fontRec.toUnicodeRef) {
          context.assign(fontRec.toUnicodeRef, newCMapStream);
        } else {
          const newRef = context.register(newCMapStream);
          fontRec.fontDict.set(PDFName.of("ToUnicode"), newRef);
        }
      }

      restoreInfoDict(context, infoSnapshot);
      const outputBytes = await pdfDoc.save({ useObjectStreams: false });
      return {
        detectedLang,
        seed,
        totalTokens: allTokens.length,
        plannedMutations: [],
        appliedMutations: remappedEntries,
        allocatedGids: scrambledAllocated,
        warnings,
        outputBytes,
      };
    }

    return {
      detectedLang,
      seed,
      totalTokens: allTokens.length,
      plannedMutations: [],
      appliedMutations: 0,
      allocatedGids: [],
      warnings,
      outputBytes: null,
    };
  }

  // Plan semantic mutations
  const plannedMutations = planMutations(allTokens, lexicon, {
    rate,
    seed,
    driftNumbers,
    poison,
  });

  if (dryRun || plannedMutations.length === 0) {
    return {
      detectedLang,
      seed,
      totalTokens: allTokens.length,
      plannedMutations,
      appliedMutations: 0,
      allocatedGids: [],
      warnings,
      outputBytes: dryRun ? null : inputBytes,
    };
  }

  // Align each planned word mutation into glyph-level replacements
  const replacementsByFont = new Map<string, GlyphReplacement[]>();
  for (const mut of plannedMutations) {
    const span = allWordSpans[mut.tokenIndex]!;
    const glyphReps = alignWordMutation(span, mut.replacement);
    for (const rep of glyphReps) {
      let list = replacementsByFont.get(rep.occurrence.fontKey);
      if (!list) {
        list = [];
        replacementsByFont.set(rep.occurrence.fontKey, list);
      }
      list.push(rep);
    }
  }

  // Clone glyphs per font, update /FontFile2, /W or /Widths+/Encoding, and /ToUnicode
  const streamPatches = new Map<string, Map<number, CodePatch[]>>();
  const allocatedGids: number[] = [];
  const prng = createPrng(seed ^ 0x9e3779b9);

  for (const [fontKey, reps] of replacementsByFont.entries()) {
    const fontRec = supportedFonts.get(fontKey);
    if (!fontRec) continue;

    if (fontRec.kind === "type3") {
      const charProcs = fontRec.charProcsDict;
      const codeToName = fontRec.encodingCodeToName;
      if (!charProcs || !codeToName) continue;

      // Allocate unused 1-byte character codes (1..255, avoiding CR/LF and occupied codes)
      const availableCodes: number[] = [];
      for (let c = 1; c <= 255; c++) {
        if (c === 0x0a || c === 0x0d) continue;
        if (!fontRec.usedCodes.has(c)) {
          availableCodes.push(c);
        }
      }
      const shuffledCodes = prng.shuffle(availableCodes);
      let codeCursor = 0;

      // Prepare /Encoding /Differences and /Widths updates
      let encDict = resolveDict(context, fontRec.fontDict.get(PDFName.of("Encoding")));
      if (!encDict) {
        encDict = context.obj({
          Type: PDFName.of("Encoding"),
        });
        fontRec.fontDict.set(PDFName.of("Encoding"), encDict);
      }
      let diffArr = resolveArray(context, encDict.get(PDFName.of("Differences")));
      if (!diffArr) {
        diffArr = context.obj([]);
        encDict.set(PDFName.of("Differences"), diffArr);
      }

      const firstCharObj = context.lookup(fontRec.fontDict.get(PDFName.of("FirstChar")));
      const lastCharObj = context.lookup(fontRec.fontDict.get(PDFName.of("LastChar")));
      let firstChar = firstCharObj instanceof PDFNumber ? firstCharObj.asNumber() : 0;
      let lastChar = lastCharObj instanceof PDFNumber ? lastCharObj.asNumber() : 255;
      const existingWidths = new Map(fontRec.widthsMap);

      const type3CodeByCloneKey = new Map<string, number>();
      const newToUnicodeEntries = new Map<number, string>();
      // If the Type3 font had no /ToUnicode stream originally, seed all existing mappings
      if (!fontRec.toUnicodeText) {
        for (const [origC, uni] of fontRec.toUnicodeMap.entries()) {
          newToUnicodeEntries.set(origC, uni);
        }
      }

      for (const rep of reps) {
        const origCode = rep.occurrence.code;
        const k = cloneKey(origCode, rep.targetUnicode);
        if (type3CodeByCloneKey.has(k)) continue;

        const origGlyphName = codeToName.get(origCode);
        if (!origGlyphName) continue;
        const origCharProc = charProcs.get(PDFName.of(origGlyphName));
        if (!origCharProc) continue;

        if (codeCursor >= shuffledCodes.length) {
          warn(`Type3 font "${fontRec.baseFontName}" ran out of unused 1-byte character codes; remaining mutations skipped.`);
          break;
        }

        const newCode = shuffledCodes[codeCursor++]!;
        fontRec.usedCodes.add(newCode);
        type3CodeByCloneKey.set(k, newCode);
        allocatedGids.push(newCode);
        newToUnicodeEntries.set(newCode, rep.targetUnicode);

        // Register cloned glyph name pointing to the exact same CharProc stream
        // Avoid underscores so Poppler does not try to parse it as a ligature name
        const clonedGlyphName = `g${newCode}x${prng.nextInt(100, 999)}`;
        charProcs.set(PDFName.of(clonedGlyphName), origCharProc);

        // Add /Differences entry: newCode /m_...
        diffArr.push(PDFNumber.of(newCode));
        diffArr.push(PDFName.of(clonedGlyphName));

        // Copy exact original advance width
        const exactWidth = existingWidths.get(origCode) ?? fontRec.defaultWidth;
        existingWidths.set(newCode, exactWidth);
        if (newCode < firstChar) firstChar = newCode;
        if (newCode > lastChar) lastChar = newCode;
      }

      if (type3CodeByCloneKey.size === 0) continue;

      // Rebuild /FirstChar, /LastChar, /Widths
      const newWidthsArr: PDFNumber[] = [];
      for (let c = firstChar; c <= lastChar; c++) {
        newWidthsArr.push(PDFNumber.of(existingWidths.get(c) ?? fontRec.defaultWidth));
      }
      fontRec.fontDict.set(PDFName.of("FirstChar"), PDFNumber.of(firstChar));
      fontRec.fontDict.set(PDFName.of("LastChar"), PDFNumber.of(lastChar));
      fontRec.fontDict.set(PDFName.of("Widths"), context.obj(newWidthsArr));

      // Patch /ToUnicode CMap stream
      const patchedCMapText = patchToUnicodeCMap(
        fontRec.toUnicodeText,
        newToUnicodeEntries,
        1
      );
      const cmapBytes = new TextEncoder().encode(patchedCMapText);
      const newCMapStream = createFlateStream(context, cmapBytes);
      if (fontRec.toUnicodeRef) {
        context.assign(fontRec.toUnicodeRef, newCMapStream);
      } else {
        const newRef = context.register(newCMapStream);
        fontRec.fontDict.set(PDFName.of("ToUnicode"), newRef);
      }

      // Record content stream byte patches
      for (const rep of reps) {
        const k = cloneKey(rep.occurrence.code, rep.targetUnicode);
        const newCode = type3CodeByCloneKey.get(k);
        if (newCode === undefined) continue;

        let byToken = streamPatches.get(rep.occurrence.streamId);
        if (!byToken) {
          byToken = new Map<number, CodePatch[]>();
          streamPatches.set(rep.occurrence.streamId, byToken);
        }
        let patches = byToken.get(rep.occurrence.tokenIndex);
        if (!patches) {
          patches = [];
          byToken.set(rep.occurrence.tokenIndex, patches);
        }
        patches.push({
          codeIndex: rep.occurrence.codeIndex,
          newCode,
          codeByteLength: 1,
        });
      }

      continue;
    }

    if (!fontRec.fontFile2Bytes || !fontRec.fontFile2Ref) continue;
    const fontFile2Bytes = fontRec.fontFile2Bytes;
    const fontFile2Ref = fontRec.fontFile2Ref;

    // Resolve originalGid for each replacement
    const cloneRequests: CloneRequest[] = [];
    const repToOriginalGid = new Map<GlyphReplacement, number>();

    for (const rep of reps) {
      let origGid: number | null = null;
      if (fontRec.kind === "type0-identity-h") {
        // In Identity-H with Identity CIDToGIDMap, code === CID === GID
        origGid = rep.occurrence.code;
      } else {
        // Simple TrueType: map character code -> Unicode -> GID in FontFile2
        const unicodeStr = fontRec.toUnicodeMap.get(rep.occurrence.code);
        if (unicodeStr && unicodeStr.length > 0) {
          const cp = unicodeStr.codePointAt(0)!;
          origGid = lookupGidByUnicode(fontFile2Bytes, cp);
        }
        if (origGid === null) {
          origGid = lookupGidByName(fontFile2Bytes, String.fromCharCode(rep.occurrence.code));
        }
      }

      if (origGid !== null && origGid > 0) {
        repToOriginalGid.set(rep, origGid);
        cloneRequests.push({
          originalGid: origGid,
          targetUnicode: rep.targetUnicode,
        });
      }
    }

    if (cloneRequests.length === 0) continue;

    const fontSeed = (seed ^ prng.nextInt(1, 0x7fffffff)) >>> 0;
    const cloneResult = cloneFontGlyphs(fontFile2Bytes, cloneRequests, {
      seed: fontSeed,
      assignPuaUnicodes: fontRec.kind === "simple-truetype",
    });

    if (cloneResult.clonedMap.size === 0) continue;

    // 1. Replace embedded /FontFile2 stream with mutated TrueType binary
    const newFontStream = createFlateStream(context, cloneResult.fontBytes, {
      Length1: PDFNumber.of(cloneResult.fontBytes.length),
    });
    context.assign(fontFile2Ref, newFontStream);

    // 2. Prepare /ToUnicode additions and PDF width/encoding updates
    const newToUnicodeEntries = new Map<number, string>();
    // For simple fonts: map cloneKey -> allocated 1-byte char code
    const simpleCodeByCloneKey = new Map<string, number>();

    if (fontRec.kind === "type0-identity-h" && fontRec.descendantDict) {
      // Update /W array in descendant CIDFontType2 with exact original advance widths
      let wArr = resolveArray(context, fontRec.descendantDict.get(PDFName.of("W")));
      if (!wArr) {
        wArr = context.obj([]);
        fontRec.descendantDict.set(PDFName.of("W"), wArr);
      }

      for (const info of cloneResult.clonedMap.values()) {
        allocatedGids.push(info.clonedGid);
        newToUnicodeEntries.set(info.clonedGid, info.targetUnicode);

        const origWidth =
          fontRec.widthsMap.get(info.originalGid) ??
          Math.round((info.advanceWidth * 1000) / cloneResult.unitsPerEm);

        wArr.push(PDFNumber.of(info.clonedGid));
        wArr.push(context.obj([PDFNumber.of(origWidth)]));
      }
    } else if (fontRec.kind === "simple-truetype") {
      // Allocate unused 1-byte character codes (1..255, avoiding CR/LF/NUL and used codes)
      const availableCodes: number[] = [];
      for (let c = 1; c <= 255; c++) {
        if (c === 0x0a || c === 0x0d) continue;
        if (!fontRec.usedCodes.has(c)) {
          availableCodes.push(c);
        }
      }
      const shuffledCodes = prng.shuffle(availableCodes);
      let codeCursor = 0;

      // Prepare /Encoding /Differences and /Widths updates
      let encDict = resolveDict(context, fontRec.fontDict.get(PDFName.of("Encoding")));
      if (!encDict) {
        const baseEnc = fontRec.fontDict.get(PDFName.of("Encoding"));
        encDict = context.obj({
          Type: PDFName.of("Encoding"),
          BaseEncoding: baseEnc instanceof PDFName ? baseEnc : PDFName.of("WinAnsiEncoding"),
        });
        fontRec.fontDict.set(PDFName.of("Encoding"), encDict);
      }
      let diffArr = resolveArray(context, encDict.get(PDFName.of("Differences")));
      if (!diffArr) {
        diffArr = context.obj([]);
        encDict.set(PDFName.of("Differences"), diffArr);
      }

      const firstCharObj = context.lookup(fontRec.fontDict.get(PDFName.of("FirstChar")));
      const lastCharObj = context.lookup(fontRec.fontDict.get(PDFName.of("LastChar")));
      let firstChar = firstCharObj instanceof PDFNumber ? firstCharObj.asNumber() : 0;
      let lastChar = lastCharObj instanceof PDFNumber ? lastCharObj.asNumber() : 255;
      const existingWidths = new Map(fontRec.widthsMap);

      for (const [k, info] of cloneResult.clonedMap.entries()) {
        if (codeCursor >= shuffledCodes.length) {
          warn(`Simple TrueType font "${fontRec.baseFontName}" ran out of unused 1-byte character codes; remaining mutations skipped.`);
          break;
        }
        const newCode = shuffledCodes[codeCursor++]!;
        fontRec.usedCodes.add(newCode);
        simpleCodeByCloneKey.set(k, newCode);
        allocatedGids.push(info.clonedGid);
        newToUnicodeEntries.set(newCode, info.targetUnicode);

        // Add /Differences entry: newCode /uniXXXX
        diffArr.push(PDFNumber.of(newCode));
        diffArr.push(PDFName.of(info.glyphName));

        // Copy exact advance width
        const exactWidth = Math.round((info.advanceWidth * 1000) / cloneResult.unitsPerEm);
        existingWidths.set(newCode, exactWidth);
        if (newCode < firstChar) firstChar = newCode;
        if (newCode > lastChar) lastChar = newCode;
      }

      // Rebuild /FirstChar, /LastChar, /Widths
      const newWidthsArr: PDFNumber[] = [];
      for (let c = firstChar; c <= lastChar; c++) {
        newWidthsArr.push(PDFNumber.of(existingWidths.get(c) ?? fontRec.defaultWidth));
      }
      fontRec.fontDict.set(PDFName.of("FirstChar"), PDFNumber.of(firstChar));
      fontRec.fontDict.set(PDFName.of("LastChar"), PDFNumber.of(lastChar));
      fontRec.fontDict.set(PDFName.of("Widths"), context.obj(newWidthsArr));
    }

    // 3. Patch /ToUnicode CMap stream
    const patchedCMapText = patchToUnicodeCMap(
      fontRec.toUnicodeText,
      newToUnicodeEntries,
      fontRec.codeByteLength
    );
    const cmapBytes = new TextEncoder().encode(patchedCMapText);
    const newCMapStream = createFlateStream(context, cmapBytes);

    if (fontRec.toUnicodeRef) {
      context.assign(fontRec.toUnicodeRef, newCMapStream);
    } else {
      const newRef = context.register(newCMapStream);
      fontRec.fontDict.set(PDFName.of("ToUnicode"), newRef);
    }

    // 4. Record content stream byte patches for each glyph occurrence
    for (const rep of reps) {
      const origGid = repToOriginalGid.get(rep);
      if (origGid === undefined) continue;
      const k = cloneKey(origGid, rep.targetUnicode);
      const info = cloneResult.clonedMap.get(k);
      if (!info) continue;

      const newCode =
        fontRec.kind === "type0-identity-h"
          ? info.clonedGid
          : simpleCodeByCloneKey.get(k);
      if (newCode === undefined) continue;

      let byToken = streamPatches.get(rep.occurrence.streamId);
      if (!byToken) {
        byToken = new Map<number, CodePatch[]>();
        streamPatches.set(rep.occurrence.streamId, byToken);
      }
      let patches = byToken.get(rep.occurrence.tokenIndex);
      if (!patches) {
        patches = [];
        byToken.set(rep.occurrence.tokenIndex, patches);
      }
      patches.push({
        codeIndex: rep.occurrence.codeIndex,
        newCode,
        codeByteLength: fontRec.codeByteLength,
      });
    }
  }

  // Rewrite only the mutated content streams
  for (const sRec of streamRecords) {
    const patches = streamPatches.get(sRec.streamId);
    if (!patches || patches.size === 0) continue;

    const rewrittenBytes = rewriteContentStream(sRec.rawBytes, sRec.tokens, patches);
    // Preserve any extra entries on Form XObject dicts (BBox, Matrix, Resources, Subtype, Type)
    const extraEntries: Record<string, PDFObject> = {};
    for (const [k, v] of sRec.streamObj.dict.entries()) {
      const name = k.decodeText();
      if (name === "Filter" || name === "Length" || name === "DecodeParms") continue;
      extraEntries[name] = v;
    }

    const updatedStream = createFlateStream(context, rewrittenBytes, extraEntries);
    context.assign(sRec.streamRef, updatedStream);
  }

  // Explicitly restore original Info dict before saving so /Producer & /Creator stay untouched
  restoreInfoDict(context, infoSnapshot);
  const outputBytes = await pdfDoc.save({ useObjectStreams: false });

  return {
    detectedLang,
    seed,
    totalTokens: allTokens.length,
    plannedMutations,
    appliedMutations: plannedMutations.length,
    allocatedGids,
    warnings,
    outputBytes,
  };
}
