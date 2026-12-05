/**
 * /ToUnicode CMap parser and serializer.
 *
 * Supports beginbfchar/endbfchar and beginbfrange/endbfrange (both direct
 * destination and array destination forms), multi-character UTF-16BE strings
 * (including accented Portuguese characters), and empty deletion mappings.
 */

export interface ParsedCMap {
  /** Map from character code (1-byte or 2-byte integer) to Unicode string */
  mappings: Map<number, string>;
  /** Code byte length detected from codespacerange or entries (1 or 2) */
  codeByteLength: 1 | 2;
}

/**
 * Decode a UTF-16BE hex string (e.g. "0069006E0076" or "00E1") into a JS string.
 */
export function decodeUtf16BeHex(hex: string): string {
  const cleaned = hex.replace(/\s+/g, "");
  if (cleaned.length === 0) return "";
  // Pad odd lengths defensively
  const padded = cleaned.length % 2 === 1 ? "0" + cleaned : cleaned;
  if (padded.length === 2) {
    return String.fromCharCode(Number.parseInt(padded, 16));
  }
  const units: number[] = [];
  for (let i = 0; i + 3 < padded.length; i += 4) {
    units.push(Number.parseInt(padded.slice(i, i + 4), 16));
  }
  return String.fromCharCode(...units);
}

/**
 * Encode a JS string (UTF-16) into an uppercase UTF-16BE hex string.
 * Empty string (used for character deletions) encodes to U+FEFF (Zero-Width No-Break Space)
 * so PDF extractors like pdfjs-dist honor the ToUnicode entry instead of falling
 * back to raw CID bytes.
 */
export function encodeUtf16BeHex(str: string): string {
  if (str.length === 0) return "FEFF";
  let out = "";
  for (let i = 0; i < str.length; i++) {
    out += str.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0");
  }
  return out;
}

function incrementUtf16BeHex(hex: string, offset: number): string {
  if (offset === 0) return hex;
  const cleaned = hex.replace(/\s+/g, "");
  if (cleaned.length < 4) {
    const val = (Number.parseInt(cleaned || "0", 16) + offset) & 0xffff;
    return val.toString(16).toUpperCase().padStart(4, "0");
  }
  const prefix = cleaned.slice(0, -4);
  const lastUnit = Number.parseInt(cleaned.slice(-4), 16);
  const nextUnit = (lastUnit + offset) & 0xffff;
  return prefix + nextUnit.toString(16).toUpperCase().padStart(4, "0");
}

function formatCodeHex(code: number, byteLen: 1 | 2): string {
  return code
    .toString(16)
    .toUpperCase()
    .padStart(byteLen * 2, "0");
}

/**
 * Parse a PDF /ToUnicode CMap stream into a Map<number, string>.
 */
export function parseToUnicodeCMap(cmapText: string): ParsedCMap {
  const mappings = new Map<number, string>();
  let codeByteLength: 1 | 2 = 2;

  // Detect code byte length from begincodespacerange
  const codespaceMatch = /begincodespacerange([\s\S]*?)endcodespacerange/.exec(cmapText);
  if (codespaceMatch) {
    const hexMatch = /<([0-9A-Fa-f]+)>/.exec(codespaceMatch[1]!);
    if (hexMatch && hexMatch[1]!.length <= 2) {
      codeByteLength = 1;
    } else if (hexMatch && hexMatch[1]!.length >= 4) {
      codeByteLength = 2;
    }
  }

  // Parse all beginbfchar ... endbfchar sections
  const bfcharBlockRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = bfcharBlockRe.exec(cmapText)) !== null) {
    const body = blockMatch[1]!;
    const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g;
    let pairMatch: RegExpExecArray | null;
    while ((pairMatch = pairRe.exec(body)) !== null) {
      const srcHex = pairMatch[1]!;
      const dstHex = pairMatch[2]!;
      const code = Number.parseInt(srcHex, 16);
      mappings.set(code, decodeUtf16BeHex(dstHex));
      if (!codespaceMatch) {
        codeByteLength = srcHex.length <= 2 ? 1 : 2;
      }
    }
  }

  // Parse all beginbfrange ... endbfrange sections
  const bfrangeBlockRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((blockMatch = bfrangeBlockRe.exec(cmapText)) !== null) {
    const body = blockMatch[1]!;
    const rangeRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:\[([\s\S]*?)\]|<([0-9A-Fa-f]*)>)/g;
    let rangeMatch: RegExpExecArray | null;
    while ((rangeMatch = rangeRe.exec(body)) !== null) {
      const startCode = Number.parseInt(rangeMatch[1]!, 16);
      const endCode = Number.parseInt(rangeMatch[2]!, 16);
      const arrayBody = rangeMatch[3];
      const directDst = rangeMatch[4];

      if (arrayBody !== undefined) {
        const hexItems: string[] = [];
        const itemRe = /<([0-9A-Fa-f]*)>/g;
        let itemMatch: RegExpExecArray | null;
        while ((itemMatch = itemRe.exec(arrayBody)) !== null) {
          hexItems.push(itemMatch[1]!);
        }
        for (let code = startCode, idx = 0; code <= endCode && idx < hexItems.length; code++, idx++) {
          mappings.set(code, decodeUtf16BeHex(hexItems[idx]!));
        }
      } else if (directDst !== undefined) {
        for (let code = startCode; code <= endCode; code++) {
          const dstHex = incrementUtf16BeHex(directDst, code - startCode);
          mappings.set(code, decodeUtf16BeHex(dstHex));
        }
      }
    }
  }

  return { mappings, codeByteLength };
}

/**
 * Merge new cloned GID -> Unicode mappings into an existing map and serialize
 * back to a valid PDF /ToUnicode CMap stream with ≤100 entries per beginbfchar block.
 */
export function serializeToUnicodeCMap(
  mappings: Map<number, string>,
  codeByteLength: 1 | 2
): string {
  const sortedEntries = Array.from(mappings.entries()).sort((a, b) => a[0] - b[0]);

  const lines: string[] = [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "/CIDSystemInfo",
    "<< /Registry (Adobe)",
    "   /Ordering (UCS)",
    "   /Supplement 0",
    ">> def",
    "/CMapName /Adobe-Identity-UCS def",
    "/CMapType 2 def",
    "1 begincodespacerange",
    codeByteLength === 1 ? "<00> <FF>" : "<0000> <FFFF>",
    "endcodespacerange",
  ];

  const CHUNK_SIZE = 100;
  for (let i = 0; i < sortedEntries.length; i += CHUNK_SIZE) {
    const chunk = sortedEntries.slice(i, i + CHUNK_SIZE);
    lines.push(`${chunk.length} beginbfchar`);
    for (const [code, unicodeStr] of chunk) {
      const srcHex = formatCodeHex(code, codeByteLength);
      const dstHex = encodeUtf16BeHex(unicodeStr);
      lines.push(`<${srcHex}> <${dstHex}>`);
    }
    lines.push("endbfchar");
  }

  lines.push(
    "endcmap",
    "CMapName currentdict /CMap defineresource pop",
    "end",
    "end",
    ""
  );

  return lines.join("\n");
}

/**
 * Convenience helper: parse an existing CMap, insert only the new cloned
 * entries, and serialize back to a valid PDF CMap stream.
 */
export function patchToUnicodeCMap(
  existingCMapText: string | null,
  newEntries: Map<number, string>,
  fallbackCodeByteLength: 1 | 2
): string {
  const parsed = existingCMapText
    ? parseToUnicodeCMap(existingCMapText)
    : { mappings: new Map<number, string>(), codeByteLength: fallbackCodeByteLength };

  for (const [code, unicodeStr] of newEntries.entries()) {
    parsed.mappings.set(code, unicodeStr);
  }

  return serializeToUnicodeCMap(parsed.mappings, parsed.codeByteLength);
}
