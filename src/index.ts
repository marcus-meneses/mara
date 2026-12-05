export {
  type LanguageLexicon,
  type LangOption,
  type SupportedLang,
  type PlannedMutation,
  type PlanMutationsOptions,
  createPrng,
  loadLexicon,
  detectLanguage,
  matchCapitalization,
  findSemanticReplacement,
  planMutations,
} from "./rules.js";

export {
  type CloneRequest,
  type ClonedGlyphInfo,
  type FontCloneResult,
  cloneKey,
  cloneFontGlyphs,
} from "./fontCloner.js";

export {
  type ParsedCMap,
  decodeUtf16BeHex,
  encodeUtf16BeHex,
  parseToUnicodeCMap,
  serializeToUnicodeCMap,
  patchToUnicodeCMap,
} from "./cmapPatcher.js";

export {
  type ContentToken,
  type FontDecodingContext,
  type GlyphOccurrence,
  type WordSpan,
  type GlyphReplacement,
  type CodePatch,
  tokenizeContentStream,
  extractWordSpans,
  alignWordMutation,
  rewriteContentStream,
} from "./streamRewriter.js";

export {
  type MaraOptions,
  type MaraResult,
  processPdf,
} from "./processor.js";
