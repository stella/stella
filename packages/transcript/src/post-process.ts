/**
 * Strips isolated trailing video/subtitle credit hallucinations that speech
 * recognition models occasionally emit after trailing silence.
 *
 * Only unmistakable subtitle/video artifacts are removed, and only when they
 * stand alone as the whole transcript or as a trailing sentence or line.
 */

const TRAILING_CREDIT_PATTERNS: readonly RegExp[] = [
  /thanks?(?:\s+you)?\s+for\s+watching[.!]?$/iu,
  /thank\s+you\s+for\s+watching[.!]?$/iu,
  /subtitles?\s+(?:by|provided\s+by|created\s+by)\s+[^.!?\n]+[.!]?$/iu,
  /captions?\s+(?:by|provided\s+by)\s+[^.!?\n]+[.!]?$/iu,
  /(?:untertitel|subtitles?|titulky|napisy|sous-titres|subtítulos|legendas)\b[^.!?\n]*amara\.org[^.!?\n]*[.!]?$/iu,
  /titulky\s+(?:vytvořil[ao]?|přeložil[ao]?|by)\b[^.!?\n]*[.!]?$/iu,
  /untertitel\s+(?:von|der)\b[^.!?\n]*[.!]?$/iu,
  /napisy\s+(?:stworzone|opracowane)\s+przez\b[^.!?\n]*[.!]?$/iu,
  /sous-titres\s+réalisés\s+par\b[^.!?\n]*[.!]?$/iu,
  /subtítulos\s+(?:realizados|por)\b[^.!?\n]*[.!]?$/iu,
  /legendas\s+(?:pela\s+comunidade|por)\b[^.!?\n]*[.!]?$/iu,
];

const isSentenceBoundaryBefore = (text: string, index: number): boolean => {
  if (index === 0) {
    return true;
  }
  let cursor = index - 1;
  while (cursor >= 0 && /\s/u.test(text[cursor] ?? "")) {
    if (text[cursor] === "\n") {
      return true;
    }
    cursor -= 1;
  }
  if (cursor < 0) {
    return true;
  }
  const prev = text[cursor];
  return prev === "." || prev === "!" || prev === "?" || prev === "…";
};

/**
 * Removes trailing subtitle/video credit hallucinations while preserving all
 * substantive dictated text.
 */
export const stripTrailingSubtitleCredits = (text: string): string => {
  let current = text.trimEnd();
  let changed = true;
  while (changed && current.length > 0) {
    changed = false;
    for (const pattern of TRAILING_CREDIT_PATTERNS) {
      const match = pattern.exec(current);
      if (match !== null && isSentenceBoundaryBefore(current, match.index)) {
        current = current.slice(0, match.index).trimEnd();
        changed = true;
        break;
      }
    }
  }
  return current;
};
