import { useState } from "react";

import { panic } from "better-result";

import { useExternalSyncEffect } from "@stll/ui/effects";
import { usePrefersReducedMotion } from "@stll/ui/hooks/use-prefers-reduced-motion";

/** One word of the sample phrase: as it is said, and as it is typed after
 *  the cleanup. `typed` is `null` for a word the cleanup drops. */
export type SpokenWord = { heard: string; id: string; typed: string | null };

const lettersOf = (word: string) =>
  word.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, "");

/** Matches the clean sentence to the words said, in order: what has no
 *  match is a filler or a word said twice. */
export const alignSpokenWords = (
  heard: string,
  typed: string,
): SpokenWord[] => {
  const clean = typed.split(" ");
  const words: SpokenWord[] = [];
  let next = 0;
  for (const [index, word] of heard.split(" ").entries()) {
    const candidate = clean.at(next);
    const kept =
      candidate !== undefined && lettersOf(candidate) === lettersOf(word);
    words.push({
      heard: word,
      id: `${String(index)}-${word}`,
      typed: kept ? candidate : null,
    });
    if (kept) {
      next += 1;
    }
  }
  return words;
};

export type DictationFilmStage = "finishing" | "listening" | "typed";

type DictationFilmFrame = {
  ms: number;
  /** How many words have been said. */
  spoken: number;
  stage: DictationFilmStage;
};

const OPENING_MS = 700;
const WORD_MS = 230;
const LAST_WORD_MS = 500;
const FINISHING_MS = 1100;
/** Long enough to read the sentence and to look away from it. */
const TYPED_MS = 5200;

/** The film of one dictation: the words are said one by one, stella
 *  finishes, and the sentence stays. It is a script; nothing listens. */
export const dictationFilm = (words: number): DictationFilmFrame[] => [
  { ms: OPENING_MS, spoken: 0, stage: "listening" },
  ...Array.from({ length: words }, (_, index): DictationFilmFrame => ({
    ms: index === words - 1 ? LAST_WORD_MS : WORD_MS,
    spoken: index + 1,
    stage: "listening",
  })),
  { ms: FINISHING_MS, spoken: words, stage: "finishing" },
  { ms: TYPED_MS, spoken: words, stage: "typed" },
];

/** Where the film is now. With reduced motion it is its last frame. */
export const useDictationFilm = (words: number): DictationFilmFrame => {
  const still = usePrefersReducedMotion();
  const film = dictationFilm(words);
  const last = film.length - 1;
  const [position, setPosition] = useState(0);
  // A shorter phrase, after a language change, starts within its own film.
  const index = still ? last : position % film.length;
  const frame = film[index] ?? panic("The dictation film has no such frame.");
  useExternalSyncEffect(() => {
    if (still) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setPosition(index + 1);
    }, frame.ms);
    return () => {
      window.clearTimeout(timer);
    };
  }, [frame.ms, index, still]);
  return frame;
};
