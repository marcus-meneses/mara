import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type SupportedLang = "en" | "pt";
export type LangOption = SupportedLang | "auto";

export interface PrefixRule {
  add?: string;
  strip?: string;
  swap?: [string, string];
  safeStems?: string[];
}

export interface SuffixRule {
  swap: [string, string];
}

export interface LanguageLexicon {
  lang: SupportedLang;
  stopwords: string[];
  exactSwaps: Record<string, string>;
  prefixRules: PrefixRule[];
  suffixRules: SuffixRule[];
}

export interface PlannedMutation {
  tokenIndex: number;
  original: string;
  replacement: string;
}

export interface PlanMutationsOptions {
  rate: number;
  seed: number;
  driftNumbers?: boolean;
  poison?: boolean;
}

export interface Prng {
  next(): number;
  nextInt(min: number, max: number): number;
  shuffle<T>(items: T[]): T[];
}

/**
 * Deterministic Mulberry32 PRNG.
 */
export function createPrng(seed: number): Prng {
  let state = seed >>> 0;

  function next(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  function nextInt(min: number, max: number): number {
    if (max <= min) return min;
    return min + Math.floor(next() * (max - min + 1));
  }

  function shuffle<T>(items: T[]): T[] {
    const copy = items.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      const tmp = copy[i]!;
      copy[i] = copy[j]!;
      copy[j] = tmp;
    }
    return copy;
  }

  return { next, nextInt, shuffle };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEXICON_CACHE = new Map<SupportedLang, LanguageLexicon>();

function resolveLexiconPath(lang: SupportedLang): string {
  // Works both from src/ (dev/vitest) and dist/ (built)
  const candidate = path.resolve(__dirname, "..", "lexicons", `${lang}.json`);
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  const cwdCandidate = path.resolve(process.cwd(), "lexicons", `${lang}.json`);
  if (fs.existsSync(cwdCandidate)) {
    return cwdCandidate;
  }
  throw new Error(`Lexicon file not found for language "${lang}" (checked ${candidate} and ${cwdCandidate})`);
}

export function loadLexicon(lang: SupportedLang): LanguageLexicon {
  const cached = LEXICON_CACHE.get(lang);
  if (cached) return cached;
  const filePath = resolveLexiconPath(lang);
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw) as LanguageLexicon;
  LEXICON_CACHE.set(lang, parsed);
  return parsed;
}

const PT_DIACRITIC_RE = /[áàâãéêíóôõúç]/i;

/**
 * Lightweight language detection (en vs pt) using stopword hit-rate
 * with a Portuguese diacritic tie-breaker.
 */
export function detectLanguage(
  tokens: string[],
  enLexicon: LanguageLexicon = loadLexicon("en"),
  ptLexicon: LanguageLexicon = loadLexicon("pt")
): SupportedLang {
  const enStops = new Set(enLexicon.stopwords.map((w) => w.normalize("NFC").toLowerCase()));
  const ptStops = new Set(ptLexicon.stopwords.map((w) => w.normalize("NFC").toLowerCase()));

  let enHits = 0;
  let ptHits = 0;
  let ptDiacriticHits = 0;

  for (const rawToken of tokens) {
    const token = rawToken.normalize("NFC").toLowerCase();
    if (enStops.has(token)) enHits++;
    if (ptStops.has(token)) ptHits++;
    if (PT_DIACRITIC_RE.test(token)) ptDiacriticHits++;
  }

  if (ptHits > enHits) return "pt";
  if (enHits > ptHits) return "en";
  return ptDiacriticHits > 0 ? "pt" : "en";
}

/**
 * Preserve original capitalization pattern (UPPERCASE, Title Case, lowercase).
 */
export function matchCapitalization(original: string, replacement: string): string {
  if (!original || !replacement) return replacement;
  const normOrig = original.normalize("NFC");
  const normRep = replacement.normalize("NFC");

  const upperOrig = normOrig.toLocaleUpperCase();
  const lowerOrig = normOrig.toLocaleLowerCase();

  if (normOrig === upperOrig && normOrig !== lowerOrig) {
    return normRep.toLocaleUpperCase();
  }

  const firstChar = normOrig.slice(0, 1);
  const restChars = normOrig.slice(1);
  if (
    firstChar === firstChar.toLocaleUpperCase() &&
    firstChar !== firstChar.toLocaleLowerCase() &&
    restChars === restChars.toLocaleLowerCase()
  ) {
    return normRep.slice(0, 1).toLocaleUpperCase() + normRep.slice(1).toLocaleLowerCase();
  }

  return normRep.toLocaleLowerCase();
}

const UNIT_SWAPS: Record<string, string> = {
  ms: "s",
  s: "ms",
  mg: "g",
  g: "mg",
  km: "m",
  kb: "mb",
  mb: "gb",
  gb: "mb",
};

const LOGIC_SWAPS_EN: Record<string, string> = {
  and: "or",
  or: "and",
  yes: "no",
  no: "yes",
  all: "none",
  none: "all",
  every: "no",
  only: "never",
  if: "unless",
  unless: "if",
};

const LOGIC_SWAPS_PT: Record<string, string> = {
  sim: "não",
  não: "sim",
  todos: "nenhum",
  todas: "nenhuma",
  todo: "nenhum",
  toda: "nenhuma",
  nenhum: "todos",
  nenhuma: "todas",
  apenas: "nunca",
  somente: "nunca",
};

const MATH_LOGIC_OPERATOR_SWAPS: Record<string, string> = {
  "<": ">",
  ">": "<",
  "<=": ">=",
  ">=": "<=",
  "==": "!=",
  "!=": "==",
  "===": "!==",
  "!==": "===",
  "&&": "||",
  "||": "&&",
  "≤": "≥",
  "≥": "≤",
  "=": "≠",
  "≠": "=",
};

const NUMBER_UNIT_RE = /^(\d+(?:[.,]\d+)?)(ms|mg|km|kb|mb|gb|s|g)$/i;
const PURE_NUMBER_RE = /^(\d+(?:[.,]\d+)?)(%?)$/;
const LETTERS_ONLY_RE = /^[\p{L}]+$/u;

const DIGIT_FLIP: Record<string, string> = {
  "0": "1",
  "1": "0",
  "2": "7",
  "3": "8",
  "4": "9",
  "5": "2",
  "6": "4",
  "7": "3",
  "8": "5",
  "9": "6",
};

function jamNumberToken(token: string): string | null {
  const match = PURE_NUMBER_RE.exec(token);
  if (!match) return null;
  const numPart = match[1]!;
  const suffix = match[2]!;

  // Clamp percentage drift to plausible [1%, 99%] values when original <= 100%
  if (suffix === "%") {
    const usesComma = numPart.includes(",");
    const decMatch = /[.,](\d+)$/.exec(numPart);
    const decPlaces = decMatch ? decMatch[1]!.length : 0;
    const val = Number.parseFloat(numPart.replace(",", "."));
    if (!Number.isNaN(val) && val >= 0 && val <= 100) {
      let nextVal: number;
      if (val === 100) {
        nextVal = 80;
      } else if (val === 0) {
        nextVal = 20;
      } else if (val > 50) {
        nextVal = Math.max(1, val - 30);
      } else {
        nextVal = Math.min(99, val + 30);
      }
      const formatted = nextVal.toFixed(decPlaces);
      return (usesComma ? formatted.replace(".", ",") : formatted) + "%";
    }
  }

  // Mutate the most significant non-zero digit (or first digit for "0") to preserve length and formatting
  const chars = Array.from(numPart);
  let targetIdx = chars.findIndex((c) => c >= "1" && c <= "9");
  if (targetIdx === -1) {
    targetIdx = chars.findIndex((c) => c === "0");
  }
  if (targetIdx === -1) return null;

  const origDigit = chars[targetIdx]!;
  const flipped = DIGIT_FLIP[origDigit];
  if (!flipped || flipped === origDigit) return null;
  // Avoid leading zero on multi-digit integers
  if (targetIdx === 0 && chars.length > 1 && chars[1] !== "." && chars[1] !== "," && flipped === "0") {
    chars[targetIdx] = "9";
  } else {
    chars[targetIdx] = flipped;
  }
  return chars.join("") + suffix;
}

export function findSemanticReplacement(
  rawToken: string,
  lexicon: LanguageLexicon,
  driftNumbers = false,
  poison = false
): string | null {
  const token = rawToken.normalize("NFC");
  if (!token) return null;

  // 0. Logical & mathematical operator swaps (--poison)
  if (poison && token in MATH_LOGIC_OPERATOR_SWAPS) {
    return MATH_LOGIC_OPERATOR_SWAPS[token]!;
  }

  const lower = token.toLocaleLowerCase();

  // 1. Exact curated / compiled swaps
  const exact = lexicon.exactSwaps[lower];
  if (exact && exact !== lower) {
    return matchCapitalization(token, exact);
  }

  // 2. Prefix rules (with safeStems whitelist)
  if (LETTERS_ONLY_RE.test(lower)) {
    for (const rule of lexicon.prefixRules) {
      const safeSet = rule.safeStems ? new Set(rule.safeStems.map((s) => s.normalize("NFC").toLocaleLowerCase())) : null;

      if (rule.swap) {
        const [p1, p2] = rule.swap.map((p) => p.normalize("NFC").toLocaleLowerCase()) as [string, string];
        if (lower.startsWith(p1) && lower.length > p1.length + 2) {
          const stem = lower.slice(p1.length);
          if (!safeSet || safeSet.has(stem)) {
            return matchCapitalization(token, p2 + stem);
          }
        }
        if (lower.startsWith(p2) && lower.length > p2.length + 2) {
          const stem = lower.slice(p2.length);
          if (!safeSet || safeSet.has(stem)) {
            return matchCapitalization(token, p1 + stem);
          }
        }
      }

      if (rule.strip) {
        const prefix = rule.strip.normalize("NFC").toLocaleLowerCase();
        if (lower.startsWith(prefix) && lower.length > prefix.length + 2) {
          const stem = lower.slice(prefix.length);
          if (safeSet && safeSet.has(stem)) {
            return matchCapitalization(token, stem);
          }
        }
      }

      if (rule.add) {
        const prefix = rule.add.normalize("NFC").toLocaleLowerCase();
        if (safeSet && safeSet.has(lower)) {
          return matchCapitalization(token, prefix + lower);
        }
      }
    }

    // 3. Suffix rules
    for (const rule of lexicon.suffixRules) {
      const [s1, s2] = rule.swap.map((s) => s.normalize("NFC").toLocaleLowerCase()) as [string, string];
      if (lower.endsWith(s1) && lower.length >= s1.length + 3) {
        const stem = lower.slice(0, -s1.length);
        return matchCapitalization(token, stem + s2);
      }
      if (lower.endsWith(s2) && lower.length >= s2.length + 3) {
        const stem = lower.slice(0, -s2.length);
        return matchCapitalization(token, stem + s1);
      }
    }

    // 4. Logical connectives & quantifiers (--poison)
    if (poison) {
      const logicTable = lexicon.lang === "pt" ? LOGIC_SWAPS_PT : LOGIC_SWAPS_EN;
      const logicSwap = logicTable[lower];
      if (logicSwap && logicSwap !== lower) {
        return matchCapitalization(token, logicSwap);
      }
    }
  }

  // 5. Subtle unit/number drift (--drift-numbers or --poison)
  if (driftNumbers || poison) {
    if (lower in UNIT_SWAPS) {
      const swapped = UNIT_SWAPS[lower]!;
      return matchCapitalization(token, swapped);
    }
    const numUnitMatch = NUMBER_UNIT_RE.exec(token);
    if (numUnitMatch) {
      const numPart = numUnitMatch[1]!;
      const unitPart = numUnitMatch[2]!;
      const swappedUnit = UNIT_SWAPS[unitPart.toLowerCase()];
      if (swappedUnit) {
        return numPart + matchCapitalization(unitPart, swappedUnit);
      }
    }
  }

  // 6. Mathematical / numeric jammer (--poison)
  if (poison) {
    const jammed = jamNumberToken(token);
    if (jammed && jammed !== token) {
      return jammed;
    }
  }

  return null;
}

/**
 * Deterministically plan token-level semantic inversions for a document.
 */
export function planMutations(
  tokens: string[],
  lexicon: LanguageLexicon,
  options: PlanMutationsOptions
): PlannedMutation[] {
  const { rate, seed, driftNumbers = false, poison = false } = options;
  if (rate <= 0 || tokens.length === 0) {
    return [];
  }

  const candidates: PlannedMutation[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const replacement = findSemanticReplacement(token, lexicon, driftNumbers, poison);
    if (replacement && replacement !== token) {
      candidates.push({
        tokenIndex: i,
        original: token,
        replacement,
      });
    }
  }

  if (candidates.length === 0) {
    return [];
  }

  if (rate >= 1) {
    return candidates;
  }

  const prng = createPrng(seed);
  const targetCount = Math.min(candidates.length, Math.max(1, Math.round(tokens.length * rate)));
  const selected = prng.shuffle(candidates).slice(0, targetCount);
  selected.sort((a, b) => a.tokenIndex - b.tokenIndex);
  return selected;
}
