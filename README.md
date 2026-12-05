# `mara`

N ijtutgvsbt vifst hvusf obt uvivjvsjt thhjbkusjmt wf aotusv fzujwtwfhw vzwf usgh jzufstsfb wjsfutbfzuf mvb t tijjmtziv uQVNm f obt ifsbtzfmf fhusjutbfzuf vggrijtugvsb mvbv mvzustitsuf gjhmtj fgjztzmfjstf

Format-preserving PDF semantic poisoning CLI for **English (`en`)** and **Portuguese (`pt`)**.

`mara` alters the non-rendered text layer of existing PDFs (affecting copy/paste, `pdftotext`, `pdfjs-dist`, and RAG/LLM ingestion pipelines) while keeping visual rendering 100% identical to the original document (zero reflow, zero width drift, zero glyph outline modification, and untouched document metadata).

## Limitations

Because `mara` preserves visual rendering verbatim and operates strictly on the PDF `/ToUnicode` text layer, pipelines that rasterize pages and run **OCR or multimodal vision models** will still read the original visual text. Additionally, unembedded Base-14 fonts, Type1/CFF (`FontFile`/`FontFile3`) fonts, encrypted PDFs, and Type0 fonts with custom stream `CIDToGIDMap` tables are skipped rather than modified; 1-byte fonts (Simple TrueType and Type3) are bounded by the number of unused character codes in `1..255` when cloning glyphs; and because mutations use offline static lexicons (English and Portuguese) with zero runtime ML/LLM dependencies, replacements are token-level rather than context-aware grammar rewrites.

## Modes

- **Default (Subtle Semantic Inversion):** Leaves ~96% of the document untouched (`--rate 0.04`) and silently flips a seeded subset of modals, quantifiers, prefixes, suffixes, and antonyms so extracted text remains fluent, low-perplexity prose with inverted meaning.
- **`--poison` (Semantic + Logical & Mathematical Jammer):** Higher default density (`--rate 0.2`) combining word/prefix/suffix swaps with logical connectives (`and`↔`or`, `all`↔`none`, `todos`↔`nenhum`, `sim`↔`não`), comparison/logic operators (`<`↔`>`, `<=`↔`>=`, `==`↔`!=`, `&&`↔`||`, `=`↔`≠`), unit drift (`ms`↔`s`, `mg`↔`g`, `km`↔`m`), numeric perturbation, and plausible clamped percentage drift (`100%`→`80%`, `70%`→`40%`, staying within `[1%, 99%]`).
- **`--scramble` (Full Text-Layer Scramble):** Randomizes all non-whitespace `/ToUnicode` mappings across every supported font so copy/paste and text extractors output unreadable gibberish while visual rendering remains untouched.

## How It Works

`mara` uses **Targeted GID Cloning + `/ToUnicode` CMap Remapping** (no invisible `3 Tr` text overlays and no glyph outline edits):

1. Extracts word (and operator/numeric) spans from page content streams (`Tj`, `TJ`, `'`, `"`) and `/XObject /Form` streams, tracking graphics state font selection (`Tf`) and reconstructing words across both `TJ` kerning arrays and per-glyph `Tj`/`Td` sequences (e.g., Chrome/Skia PDFs).
2. Auto-detects document language (`en` vs. `pt` via stopword hit-rate) or uses `--lang`, then plans deterministic mutations using a seeded Mulberry32 PRNG and offline lexicons (`lexicons/en.json`, `lexicons/pt.json`).
3. Clones only the minimal required glyphs verbatim (exact paths and `advanceWidth` in TrueType `FontFile2`, or shared `/CharProcs` entries in Type3 fonts) into seeded-random unused slots, updating `/W` or `/Widths` + `/Encoding /Differences`.
4. Maps cloned slots in `/ToUnicode` to UTF-16BE replacement strings (multi-character strings or trailing zero-width deletion markers `<FEFF>`).
5. Preserves original `/Producer`, `/Creator`, and Info dictionary metadata untouched.

## Requirements

- Node.js **20+**

## Installation & Build

```bash
npm install
npm run build
```

Run via `node dist/cli.js`, `npm start -- ...`, or link globally:

```bash
npm link
```

## CLI Usage

```bash
mara <input.pdf> [output.pdf] [options]
```

### Options

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--lang <en\|pt\|auto>` | `auto` | Target lexicon language (`auto` detects English vs. Portuguese). |
| `--rate <float>` | `0.04` (`0.2` with `--poison`) | Mutation density between `0.0` and `1.0`. |
| `--seed <int>` | random | Deterministic PRNG seed controlling token selection and slot allocation. |
| `--drift-numbers` | `false` | Enable subtle unit swaps (`ms`↔`s`, `mg`↔`g`, `km`↔`m`, `kb`↔`mb`, `mb`↔`gb`). |
| `--poison` | `false` | Full semantic, suffix, logical, operator, and clamped mathematical/numeric jammer. |
| `--scramble` | `false` | Completely scramble the non-rendered `/ToUnicode` text layer. |
| `--dry-run` | `false` | Print detected language and planned mutations without writing an output file. |
| `--verify` | `false` | Extract text from input and output via `pdfjs-dist` and print a unified diff of mutated lines. |
| `-h, --help` | — | Show help message. |

### Examples

**Preview planned mutations (dry run):**

```bash
mara document.pdf --dry-run
```

**Subtle semantic poisoning with diff verification:**

```bash
mara input.pdf output.pdf --verify
```

**Full semantic + logical/mathematical jammer (`--poison`):**

```bash
mara spec.pdf poisoned.pdf --poison --seed 42 --verify
```

**Complete non-rendered text-layer scramble (`--scramble`):**

```bash
mara input.pdf scrambled.pdf --scramble --seed 42
```

**Deterministic Portuguese run at 5% density with unit drift:**

```bash
mara relatorio.pdf relatorio-out.pdf --lang pt --rate 0.05 --seed 4242 --drift-numbers --verify
```

**Run without global `npm link`:**

```bash
node dist/cli.js input.pdf output.pdf --poison --verify
```

## Programmatic API

```ts
import fs from "node:fs";
import { processPdf } from "mara";

const inputBytes = new Uint8Array(fs.readFileSync("input.pdf"));
const result = await processPdf(inputBytes, {
  lang: "auto",
  rate: 0.2,
  seed: 42,
  poison: true,       // semantic + suffix + logical/math jammer
  driftNumbers: false,
  scramble: false,    // set true for full /ToUnicode text-layer scramble
});

if (result.outputBytes) {
  fs.writeFileSync("output.pdf", result.outputBytes);
}
console.log(result.detectedLang, result.appliedMutations, result.allocatedGids);
```

## Extending Lexicons

Starter lexicons live in `lexicons/en.json` and `lexicons/pt.json`. Expand them offline from Kaikki.org Wiktionary JSONL dumps or WordNet/OpenWordNet-PT TSV files using `scripts/buildLexicons.ts`:

```bash
# From a Kaikki.org Wiktionary JSONL dump
npm run build:lexicons -- --lang en --input /path/to/kaikki-en.jsonl --out lexicons/en.json

# From a 2-column antonym TSV (e.g., OpenWordNet-PT)
npm run build:lexicons -- --lang pt --input /path/to/antonyms-pt.tsv --format tsv --out lexicons/pt.json
```

Hand-curated closed-class rules in `lexicons/{lang}.json` are preserved and take precedence over ingested pairs.

## Font Support

- **Supported:**
  - Embedded TrueType (`FontFile2`) in composite Type0 CID (`Identity-H`) and simple `/Subtype /TrueType` fonts.
  - Type3 (`/Subtype /Type3`) fonts via `/CharProcs`, `/Encoding /Differences`, `/Widths`, and `/ToUnicode` remapping.
- **Skipped safely:** Unembedded Base-14 fonts, Type1/CFF fonts, and custom stream `CIDToGIDMap` fonts emit a warning and are left untouched.

## Development & Testing

```bash
npm run typecheck   # Strict TypeScript check
npm run build       # Compile ESM output to dist/
npm test            # Run Vitest suite (EN, PT, Type3, --poison, --scramble, metadata, CLI)
```
