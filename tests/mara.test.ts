import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PDFDocument, PDFName, PDFNumber, StandardFonts, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { processPdf } from "../src/processor.js";
import { extractPdfText, runCli } from "../src/cli.js";
import { parseToUnicodeCMap, serializeToUnicodeCMap } from "../src/cmapPatcher.js";
import {
  extractWordSpans,
  rewriteContentStream,
  tokenizeContentStream,
} from "../src/streamRewriter.js";

function findSystemTtfFont(): Uint8Array {
  const candidates = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return new Uint8Array(fs.readFileSync(p));
    }
  }
  throw new Error(`No suitable Latin-1 TrueType font found in: ${candidates.join(", ")}`);
}

async function createSamplePdf(
  lines: string[],
  metadata: { producer: string; creator: string }
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);
  pdfDoc.setProducer(metadata.producer);
  pdfDoc.setCreator(metadata.creator);

  const fontBytes = findSystemTtfFont();
  const embeddedFont = await pdfDoc.embedFont(fontBytes, { subset: true });

  const page = pdfDoc.addPage([612, 792]);
  let y = 740;
  for (const line of lines) {
    page.drawText(line, {
      x: 50,
      y,
      size: 12,
      font: embeddedFont,
      color: rgb(0, 0, 0),
    });
    y -= 20;
  }

  return pdfDoc.save({ useObjectStreams: false });
}

const ENGLISH_LINES = [
  "The compliance team must verify every valid certificate before deployment.",
  "Automated checks should never allow careless configuration in production.",
  "All required modules include precompiled artifacts and increase reliability.",
  "Operators may enable strict auditing when external traffic is active.",
];

const PORTUGUESE_LINES = [
  "A equipe de conformidade deve verificar cada certificado válido antes da entrega.",
  "O sistema nunca permite acesso quando o módulo está ativo ou incluído na lista.",
  "É possível aumentar a segurança com controle obrigatório e resultado positivo.",
  "Os relatórios devem incluir dados corretos depois da validação completa.",
];

// eslint-disable-next-line no-control-regex
const GARBLED_CHAR_RE = /[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F]/;

describe("mara format-preserving PDF semantic poisoning", () => {
  it("poisons an English PDF, auto-detects EN, preserves metadata, and extracts clean inverted text", async () => {
    const inputBytes = await createSamplePdf(ENGLISH_LINES, {
      producer: "CustomProducer 9.1",
      creator: "OriginalWriter",
    });

    const result = await processPdf(inputBytes, {
      lang: "auto",
      rate: 0.5,
      seed: 1337,
    });

    expect(result.detectedLang).toBe("en");
    expect(result.appliedMutations).toBeGreaterThan(0);
    expect(result.allocatedGids.length).toBeGreaterThan(0);
    expect(result.outputBytes).not.toBeNull();

    const outputBytes = result.outputBytes!;

    // 1. Output PDF loads cleanly in pdf-lib and preserves original metadata
    const reloaded = await PDFDocument.load(outputBytes, { updateMetadata: false });
    expect(reloaded.getPageCount()).toBe(1);
    expect(reloaded.getProducer()).toBe("CustomProducer 9.1");
    expect(reloaded.getCreator()).toBe("OriginalWriter");

    // 2. Output PDF loads cleanly in pdfjs-dist and contains expected inversions
    const beforeText = await extractPdfText(inputBytes);
    const afterText = await extractPdfText(outputBytes);

    expect(afterText).not.toBe(beforeText);
    expect(GARBLED_CHAR_RE.test(afterText)).toBe(false);

    // Every planned replacement should appear in the extracted text
    for (const mut of result.plannedMutations) {
      expect(afterText).toContain(mut.replacement);
    }
  });

  it("poisons a Portuguese PDF with accented words, auto-detects PT, and extracts clean inverted text", async () => {
    const inputBytes = await createSamplePdf(PORTUGUESE_LINES, {
      producer: "DocGen PT 2.0",
      creator: "EditorBR",
    });

    const result = await processPdf(inputBytes, {
      lang: "auto",
      rate: 1.0, // mutate all eligible PT words including accented ones
      seed: 4242,
    });

    expect(result.detectedLang).toBe("pt");
    expect(result.appliedMutations).toBeGreaterThan(5);
    expect(result.outputBytes).not.toBeNull();

    const outputBytes = result.outputBytes!;

    // Loads cleanly in pdf-lib and preserves metadata
    const reloaded = await PDFDocument.load(outputBytes, { updateMetadata: false });
    expect(reloaded.getProducer()).toBe("DocGen PT 2.0");
    expect(reloaded.getCreator()).toBe("EditorBR");

    // Loads cleanly in pdfjs-dist with accented Portuguese inversions and zero garbled chars
    const afterText = await extractPdfText(outputBytes);
    expect(GARBLED_CHAR_RE.test(afterText)).toBe(false);

    expect(afterText).toContain("inválido");
    expect(afterText).toContain("impossível");
    expect(afterText).toContain("excluído");
    expect(afterText).toContain("sempre");
    expect(afterText).toContain("opcional");
  });

  it("is deterministic for the same --seed and allocates different GIDs for different seeds", async () => {
    const inputBytes = await createSamplePdf(ENGLISH_LINES, {
      producer: "TestProducer",
      creator: "TestCreator",
    });

    const runA1 = await processPdf(inputBytes, { lang: "en", rate: 0.25, seed: 2026 });
    const runA2 = await processPdf(inputBytes, { lang: "en", rate: 0.25, seed: 2026 });
    const runB = await processPdf(inputBytes, { lang: "en", rate: 0.25, seed: 9999 });

    expect(runA1.plannedMutations).toEqual(runA2.plannedMutations);
    expect(runA1.allocatedGids).toEqual(runA2.allocatedGids);

    // Different seeds produce different GID allocations
    expect(runA1.allocatedGids).not.toEqual(runB.allocatedGids);
  });

  it("warns and leaves unembedded Base-14 fonts untouched without crashing", async () => {
    const pdfDoc = await PDFDocument.create();
    const helvetica = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const page = pdfDoc.addPage([400, 200]);
    page.drawText("The policy must never allow invalid access.", {
      x: 20,
      y: 100,
      size: 12,
      font: helvetica,
    });
    const inputBytes = await pdfDoc.save();

    const result = await processPdf(inputBytes, { lang: "en", rate: 0.5, seed: 7 });
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings[0]).toMatch(/Skipping unsupported font/i);
    expect(result.appliedMutations).toBe(0);
    expect(result.outputBytes).not.toBeNull();
  });

  it("preserves TJ kerning numbers verbatim when rewriting content streams", () => {
    const sampleStream = "BT /F1 12 Tf [(mu) -15 (st) -300 (now)] TJ ET";
    const bytes = new TextEncoder().encode(sampleStream);
    const tokens = tokenizeContentStream(bytes);

    const spans = extractWordSpans("s0", tokens, () => ({
      fontKey: "F1",
      codeByteLength: 1,
      decodeCode: (c) => String.fromCharCode(c),
    }));

    expect(spans.map((s) => s.word)).toEqual(["must", "now"]);

    // Patch 'u' (index 1 of first string token) to code 0x90
    const firstGlyph = spans[0]!.glyphs[1]!;
    const patches = new Map([[firstGlyph.tokenIndex, [{ codeIndex: firstGlyph.codeIndex, newCode: 0x90, codeByteLength: 1 as const }]]]);
    const rewritten = new TextDecoder("latin1").decode(rewriteContentStream(bytes, tokens, patches));

    expect(rewritten).toContain("-15");
    expect(rewritten).toContain("-300");
    expect(rewritten).toContain("(st)");
    expect(rewritten).toContain("(now)");
  });

  it("chunks /ToUnicode beginbfchar blocks to <=100 entries per PDF spec", () => {
    const mappings = new Map<number, string>();
    for (let i = 1; i <= 235; i++) {
      mappings.set(i, String.fromCharCode(0x41 + (i % 26)));
    }
    const serialized = serializeToUnicodeCMap(mappings, 2);
    const counts = Array.from(serialized.matchAll(/(\d+)\s+beginbfchar/g)).map((m) =>
      Number.parseInt(m[1]!, 10)
    );
    expect(counts).toEqual([100, 100, 35]);

    const reparsed = parseToUnicodeCMap(serialized);
    expect(reparsed.mappings.size).toBe(235);
    expect(reparsed.mappings.get(1)).toBe("B");
  });

  it("poisons a Type3 font PDF cleanly via CharProcs + Encoding Differences + ToUnicode", async () => {
    const pdfDoc = await PDFDocument.create();
    const context = pdfDoc.context;
    const page = pdfDoc.addPage([500, 200]);

    // Build a minimal valid Type3 font covering the characters in our test sentence
    const sentence = "The team must never allow valid access";
    const uniqueChars = Array.from(new Set(sentence.split("")));

    const charProcsEntries: Record<string, ReturnType<typeof context.register>> = {};
    const diffItems: Array<PDFNumber | PDFName> = [PDFNumber.of(1)];
    const widths: PDFNumber[] = [];
    const cmapLines: string[] = [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "/CMapName /Type3-Test def",
      "/CMapType 2 def",
      "1 begincodespacerange",
      "<00> <FF>",
      "endcodespacerange",
      `${uniqueChars.length} beginbfchar`,
    ];

    const charToCode = new Map<string, number>();
    uniqueChars.forEach((ch, idx) => {
      const code = idx + 1;
      charToCode.set(ch, code);
      const gName = `g${code}`;
      // Minimal valid Type3 CharProc (d0 sets glyph width)
      const procStream = context.stream("600 0 d0 0 0 500 700 re f");
      charProcsEntries[gName] = context.register(procStream);
      diffItems.push(PDFName.of(gName));
      widths.push(PDFNumber.of(600));
      const codeHex = code.toString(16).toUpperCase().padStart(2, "0");
      const uniHex = ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
      cmapLines.push(`<${codeHex}> <${uniHex}>`);
    });

    cmapLines.push(
      "endbfchar",
      "endcmap",
      "CMapName currentdict /CMap defineresource pop",
      "end",
      "end"
    );

    const toUnicodeRef = context.register(context.stream(cmapLines.join("\n")));
    const charProcsDict = context.obj(charProcsEntries);
    const encodingDict = context.obj({
      Type: PDFName.of("Encoding"),
      Differences: context.obj(diffItems),
    });

    const type3FontDict = context.obj({
      Type: PDFName.of("Font"),
      Subtype: PDFName.of("Type3"),
      FontBBox: context.obj([0, 0, 1000, 1000]),
      FontMatrix: context.obj([0.001, 0, 0, 0.001, 0, 0]),
      CharProcs: charProcsDict,
      Encoding: encodingDict,
      FirstChar: PDFNumber.of(1),
      LastChar: PDFNumber.of(uniqueChars.length),
      Widths: context.obj(widths),
      ToUnicode: toUnicodeRef,
    });
    const fontRef = context.register(type3FontDict);

    const hexPayload = sentence
      .split("")
      .map((ch) => charToCode.get(ch)!.toString(16).toUpperCase().padStart(2, "0"))
      .join("");
    const contentStream = context.stream(`BT /T3F 12 Tf 50 100 Td <${hexPayload}> Tj ET`);
    const contentRef = context.register(contentStream);

    page.node.set(PDFName.of("Contents"), contentRef);
    page.node.set(
      PDFName.of("Resources"),
      context.obj({
        Font: context.obj({ T3F: fontRef }),
      })
    );

    const inputBytes = await pdfDoc.save({ useObjectStreams: false });
    const result = await processPdf(inputBytes, { lang: "en", rate: 1.0, seed: 55 });

    expect(result.warnings).toEqual([]);
    expect(result.appliedMutations).toBeGreaterThanOrEqual(3);
    expect(result.outputBytes).not.toBeNull();

    const afterText = await extractPdfText(result.outputBytes!);
    expect(GARBLED_CHAR_RE.test(afterText)).toBe(false);
    expect(afterText).toContain("may");
    expect(afterText).toContain("always");
    expect(afterText).toContain("forbid");
    expect(afterText).toContain("invalid");
  });

  it("jams suffixes, words, logical operators, and numbers with --poison", async () => {
    const inputBytes = await createSamplePdf(
      [
        "Latency must stay < 50ms and reliability >= 99% with 100% coverage when strict = true.",
        "Careless operators should never allow all requests without checks.",
      ],
      { producer: "PoisonProducer", creator: "PoisonCreator" }
    );

    const result = await processPdf(inputBytes, {
      lang: "en",
      poison: true,
      rate: 1.0,
      seed: 88,
    });

    expect(result.outputBytes).not.toBeNull();
    const afterText = await extractPdfText(result.outputBytes!);
    expect(GARBLED_CHAR_RE.test(afterText)).toBe(false);

    // Logical & mathematical operator inversions
    expect(afterText).toContain(">");
    expect(afterText).toContain("<=");
    expect(afterText).toContain("≠");
    expect(afterText).toContain("false");
    expect(afterText).toContain("or");
    // Unit & clamped percentage/numeric jamming (never > 100%)
    expect(afterText).toContain("50s");
    expect(afterText).toContain("69%");
    expect(afterText).toContain("80%");
    expect(afterText).not.toContain("900%");
    // Suffix & semantic inversion
    expect(afterText).toContain("Careful");
    expect(afterText).toContain("none");
  });

  it("completely scrambles the non-rendered text layer with --scramble while preserving metadata", async () => {
    const inputBytes = await createSamplePdf(ENGLISH_LINES, {
      producer: "ScrambleProducer",
      creator: "ScrambleCreator",
    });

    const result = await processPdf(inputBytes, { scramble: true, seed: 777 });
    expect(result.outputBytes).not.toBeNull();
    expect(result.appliedMutations).toBeGreaterThan(20);

    const reloaded = await PDFDocument.load(result.outputBytes!, { updateMetadata: false });
    expect(reloaded.getProducer()).toBe("ScrambleProducer");
    expect(reloaded.getCreator()).toBe("ScrambleCreator");

    const afterText = await extractPdfText(result.outputBytes!);
    expect(afterText).not.toContain("compliance");
    expect(afterText).not.toContain("certificate");
    expect(afterText).not.toContain("production");
  });

  it("supports CLI --dry-run and --verify end-to-end", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mara-test-"));
    const inFile = path.join(tmpDir, "in.pdf");
    const outFile = path.join(tmpDir, "out.pdf");

    try {
      const pdfBytes = await createSamplePdf(ENGLISH_LINES, {
        producer: "CliTestProducer",
        creator: "CliTestCreator",
      });
      fs.writeFileSync(inFile, pdfBytes);

      const dryCode = await runCli([inFile, "--dry-run", "--seed", "101", "--rate", "0.2"]);
      expect(dryCode).toBe(0);
      expect(fs.existsSync(outFile)).toBe(false);

      const runCode = await runCli([
        inFile,
        outFile,
        "--seed",
        "101",
        "--rate",
        "0.2",
        "--verify",
      ]);
      expect(runCode).toBe(0);
      expect(fs.existsSync(outFile)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
