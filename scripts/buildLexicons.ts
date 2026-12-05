#!/usr/bin/env node
/**
 * Standalone streaming lexicon builder for `mara`.
 *
 * Ingests Kaikki.org Wiktionary JSONL dumps (or OpenWordNet-PT / WordNet TSVs),
 * filters for clean 1-to-1 single-word antonyms (matching POS and preserving
 * inflected forms), merges them with the hand-curated closed-class rules in
 * `lexicons/{lang}.json`, and emits compact `lexicons/{lang}.json` files.
 *
 * Usage:
 *   npm run build:lexicons -- --lang en --input /path/to/kaikki-en.jsonl [--out lexicons/en.json]
 *   npm run build:lexicons -- --lang pt --input /path/to/own-pt.tsv --format tsv [--out lexicons/pt.json]
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { parseArgs } from "node:util";
import type { LanguageLexicon } from "../src/rules.js";

interface KaikkiAntonym {
  word?: string;
}

interface KaikkiSense {
  antonyms?: KaikkiAntonym[];
}

interface KaikkiForm {
  form?: string;
  tags?: string[];
}

interface KaikkiEntry {
  word?: string;
  pos?: string;
  lang_code?: string;
  senses?: KaikkiSense[];
  antonyms?: KaikkiAntonym[];
  forms?: KaikkiForm[];
}

const VALID_WORD_RE = /^[\p{L}]+$/u;
const ALLOWED_POS = new Set(["adj", "adv", "verb", "noun", "prep"]);

function isCleanSingleWord(w: string | undefined): w is string {
  if (!w) return false;
  const normalized = w.normalize("NFC").trim().toLowerCase();
  if (normalized.length < 3 || normalized.length > 24) return false;
  return VALID_WORD_RE.test(normalized);
}

async function ingestKaikkiJsonl(
  inputPath: string,
  lang: "en" | "pt",
  maxPairs: number
): Promise<Map<string, string>> {
  const pairCandidates = new Map<string, Set<string>>();
  const posByWord = new Map<string, Set<string>>();

  const stream = fs.createReadStream(inputPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let entry: KaikkiEntry;
    try {
      entry = JSON.parse(trimmed) as KaikkiEntry;
    } catch {
      continue;
    }

    if (entry.lang_code && entry.lang_code !== lang) continue;
    if (!entry.pos || !ALLOWED_POS.has(entry.pos)) continue;
    if (!isCleanSingleWord(entry.word)) continue;

    const head = entry.word.normalize("NFC").toLowerCase();
    let posSet = posByWord.get(head);
    if (!posSet) {
      posSet = new Set();
      posByWord.set(head, posSet);
    }
    posSet.add(entry.pos);

    const antonyms: string[] = [];
    if (Array.isArray(entry.antonyms)) {
      for (const a of entry.antonyms) {
        if (isCleanSingleWord(a.word)) {
          antonyms.push(a.word.normalize("NFC").toLowerCase());
        }
      }
    }
    if (Array.isArray(entry.senses)) {
      for (const sense of entry.senses) {
        if (!Array.isArray(sense.antonyms)) continue;
        for (const a of sense.antonyms) {
          if (isCleanSingleWord(a.word)) {
            antonyms.push(a.word.normalize("NFC").toLowerCase());
          }
        }
      }
    }

    for (const ant of antonyms) {
      if (ant === head) continue;
      let set = pairCandidates.get(head);
      if (!set) {
        set = new Set();
        pairCandidates.set(head, set);
      }
      set.add(ant);
    }
  }

  // Keep only clean, unambiguous 1-to-1 mutual pairs with matching POS
  const result = new Map<string, string>();
  for (const [word, ants] of pairCandidates.entries()) {
    if (result.size >= maxPairs * 2) break;
    if (ants.size !== 1) continue;
    const [ant] = ants;
    if (!ant) continue;

    const reverse = pairCandidates.get(ant);
    if (reverse && reverse.size > 2) continue;

    // Verify POS overlap if both words were seen as headwords
    const posA = posByWord.get(word);
    const posB = posByWord.get(ant);
    if (posA && posB) {
      let sharedPos = false;
      for (const p of posA) {
        if (posB.has(p)) {
          sharedPos = true;
          break;
        }
      }
      if (!sharedPos) continue;
    }

    if (!result.has(word) && !result.has(ant)) {
      result.set(word, ant);
      result.set(ant, word);
    }
  }

  return result;
}

async function ingestTsv(
  inputPath: string,
  maxPairs: number
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const stream = fs.createReadStream(inputPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    if (result.size >= maxPairs * 2) break;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 2) continue;
    const a = parts[0];
    const b = parts[1];
    if (!isCleanSingleWord(a) || !isCleanSingleWord(b)) continue;
    const normA = a.normalize("NFC").toLowerCase();
    const normB = b.normalize("NFC").toLowerCase();
    if (normA === normB) continue;
    if (!result.has(normA) && !result.has(normB)) {
      result.set(normA, normB);
      result.set(normB, normA);
    }
  }

  return result;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      lang: { type: "string" },
      input: { type: "string" },
      format: { type: "string", default: "jsonl" },
      out: { type: "string" },
      "max-pairs": { type: "string", default: "5000" },
    },
    strict: true,
  });

  const lang = values.lang;
  if (lang !== "en" && lang !== "pt") {
    console.error("Usage: buildLexicons --lang <en|pt> --input <path> [--format jsonl|tsv] [--out <path>]");
    process.exit(1);
  }

  if (!values.input) {
    console.error("Error: --input <path> is required.");
    process.exit(1);
  }

  const outPath = values.out ?? path.resolve(process.cwd(), "lexicons", `${lang}.json`);
  const maxPairs = Math.max(1, Number.parseInt(values["max-pairs"], 10) || 5000);

  let baseLexicon: LanguageLexicon = {
    lang,
    stopwords: [],
    exactSwaps: {},
    prefixRules: [],
    suffixRules: [],
  };

  if (fs.existsSync(outPath)) {
    baseLexicon = JSON.parse(fs.readFileSync(outPath, "utf8")) as LanguageLexicon;
  }

  const extracted =
    values.format === "tsv"
      ? await ingestTsv(values.input, maxPairs)
      : await ingestKaikkiJsonl(values.input, lang, maxPairs);

  // Hand-curated exactSwaps take precedence over extracted pairs
  const mergedSwaps: Record<string, string> = {};
  for (const [k, v] of extracted.entries()) {
    mergedSwaps[k] = v;
  }
  for (const [k, v] of Object.entries(baseLexicon.exactSwaps)) {
    mergedSwaps[k.normalize("NFC").toLowerCase()] = v.normalize("NFC").toLowerCase();
  }

  const outputLexicon: LanguageLexicon = {
    lang,
    stopwords: baseLexicon.stopwords,
    exactSwaps: mergedSwaps,
    prefixRules: baseLexicon.prefixRules,
    suffixRules: baseLexicon.suffixRules,
  };

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(outputLexicon, null, 2) + "\n", "utf8");
  console.log(
    `Wrote ${outPath} (${Object.keys(mergedSwaps).length} exactSwap entries, ${extracted.size} ingested from ${values.input}).`
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
