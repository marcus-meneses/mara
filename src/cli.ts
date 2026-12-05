#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createTwoFilesPatch } from "diff";
import { processPdf } from "./processor.js";
import type { LangOption } from "./rules.js";

/**
 * Extract full text from a PDF buffer using pdfjs-dist (legacy Node build),
 * reconstructing lines cleanly per page.
 */
export async function extractPdfText(pdfBytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    useSystemFonts: true,
    isEvalSupported: false,
    verbosity: 0,
  });

  const doc = await loadingTask.promise;
  const pageTexts: string[] = [];

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const textContent = await page.getTextContent();
    const lines: string[] = [];
    let currentLine = "";

    for (const item of textContent.items) {
      if (!("str" in item)) continue;
      currentLine += item.str;
      if (item.hasEOL) {
        lines.push(currentLine);
        currentLine = "";
      }
    }
    if (currentLine.length > 0) {
      lines.push(currentLine);
    }
    pageTexts.push(lines.join("\n"));
  }

  await doc.destroy();
  return pageTexts.join("\n\n");
}

function printUsage(): void {
  console.log(`Usage: mara <input.pdf> [output.pdf] [options]

Format-preserving PDF semantic poisoning CLI (English & Portuguese).

Options:
  --lang <en|pt|auto>   Target lexicon language (default: auto)
  --rate <float>        Mutation density, 0.0–1.0 (default: 0.04)
  --seed <int>          Deterministic PRNG seed (default: random)
  --drift-numbers       Enable subtle unit/number drift (ms↔s, mg↔g)
  --poison              Full semantic + suffix + logical/mathematical jammer (default rate: 0.2)
  --scramble            Completely scramble the non-rendered /ToUnicode text layer
  --dry-run             Print detected language and planned mutations without writing
  --verify              Extract text from input & output via pdfjs-dist and print unified diff
  -h, --help            Show this help message
`);
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        lang: { type: "string", default: "auto" },
        rate: { type: "string" },
        seed: { type: "string" },
        "drift-numbers": { type: "boolean", default: false },
        poison: { type: "boolean", default: false },
        scramble: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        verify: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    printUsage();
    return 1;
  }

  const { values, positionals } = parsed;

  if (values.help) {
    printUsage();
    return 0;
  }

  const inputPath = positionals[0];
  const outputPath = positionals[1];
  const dryRun = values["dry-run"];

  if (!inputPath || (!dryRun && !outputPath)) {
    console.error("Error: <input.pdf> and <output.pdf> are required (output.pdf may be omitted with --dry-run).");
    printUsage();
    return 1;
  }

  const langVal = values.lang;
  if (langVal !== "en" && langVal !== "pt" && langVal !== "auto") {
    console.error(`Error: invalid --lang value "${langVal}". Expected "en", "pt", or "auto".`);
    return 1;
  }
  const lang: LangOption = langVal;

  const defaultRate = values.poison ? 0.2 : 0.04;
  const rate = values.rate !== undefined ? Number.parseFloat(values.rate) : defaultRate;
  if (Number.isNaN(rate) || rate < 0 || rate > 1) {
    console.error(`Error: invalid --rate value "${values.rate}". Expected a number between 0 and 1.`);
    return 1;
  }

  let seed: number | undefined;
  if (values.seed !== undefined) {
    const parsedSeed = Number.parseInt(values.seed, 10);
    if (Number.isNaN(parsedSeed)) {
      console.error(`Error: invalid --seed value "${values.seed}". Expected an integer.`);
      return 1;
    }
    seed = parsedSeed;
  }

  if (!fs.existsSync(inputPath)) {
    console.error(`Error: input file not found: ${inputPath}`);
    return 1;
  }

  const inputBytes = new Uint8Array(fs.readFileSync(inputPath));

  const result = await processPdf(inputBytes, {
    lang,
    rate,
    seed,
    driftNumbers: values["drift-numbers"],
    poison: values.poison,
    scramble: values.scramble,
    dryRun,
    onWarning: (msg) => {
      console.warn(`[mara warn] ${msg}`);
    },
  });

  if (dryRun) {
    console.log(`Detected language: ${result.detectedLang}`);
    console.log(`Seed: ${result.seed}`);
    console.log(`Total word tokens: ${result.totalTokens}`);
    if (values.scramble) {
      console.log("Mode: full /ToUnicode text-layer scramble (all non-whitespace glyph mappings will be randomized)");
    } else {
      console.log(`Planned mutations (${result.plannedMutations.length}):`);
      for (const mut of result.plannedMutations) {
        console.log(`  [#${mut.tokenIndex}] ${mut.original} -> ${mut.replacement}`);
      }
    }
    return 0;
  }

  if (!result.outputBytes || !outputPath) {
    console.error("Error: failed to produce output PDF bytes.");
    return 1;
  }

  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  fs.writeFileSync(outputPath, result.outputBytes);

  console.log(
    `mara: wrote ${outputPath} | lang=${result.detectedLang} | seed=${result.seed} | mutations=${result.appliedMutations}/${result.totalTokens} | cloned_gids=${result.allocatedGids.length}`
  );

  if (values.verify) {
    const beforeText = await extractPdfText(inputBytes);
    const afterText = await extractPdfText(result.outputBytes);
    const patch = createTwoFilesPatch(
      inputPath,
      outputPath,
      beforeText,
      afterText,
      "original",
      "poisoned",
      { context: 0 }
    );
    console.log("\n--- Verification Diff (pdfjs-dist extracted text) ---");
    console.log(patch);
  }

  return 0;
}

// Execute when run directly as CLI entrypoint
const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(err);
      process.exitCode = 1;
    });
}
