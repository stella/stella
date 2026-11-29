/**
 * The fixes stella learned from how a person corrects dictated words, and
 * the changes that update them. Every device and the server apply the same
 * changes the same way, so a device works offline on its own copy and the
 * server's copy, built from the changes every device sent, is the one they
 * all converge on. Pure: no storage, no clock.
 */
import { panic } from "better-result";

import { distance, fold } from "./spelling";

export const LEARNED_FIX_STATUSES = [
  /** Seen once; not applied yet. */
  "learning",
  /** Applied to every dictation. */
  "on",
  /** Switched off by the person. */
  "off",
  /** Corrected another way, or kept as dictated: never applied. */
  "contradicted",
] as const;

export type LearnedFixStatus = (typeof LEARNED_FIX_STATUSES)[number];

/** The statuses a person sets with a fix's switch. */
export const LEARNED_FIX_SWITCHES = ["on", "off"] as const;

export type LearnedFixSwitch = (typeof LEARNED_FIX_SWITCHES)[number];

export type LearnedFix = {
  /** The words as dictated. */
  readonly from: string;
  /** The words as the person wrote them. */
  readonly to: string;
  /** How many dictations were corrected this way. */
  readonly seen: number;
  readonly status: LearnedFixStatus;
};

/** How many fixes are kept; the oldest not in use go first. */
export const LEARNED_FIX_LIMIT = 30;
/** Corrections seen before a fix applies itself. */
const SIGHTINGS_TO_APPLY = 2;

/** One thing a person did that teaches stella about a fix. */
export type LearnedFixChange =
  /** They replaced dictated words with these. */
  | { readonly type: "corrected"; readonly from: string; readonly to: string }
  /** They left a fix's words as dictated in a dictation they otherwise edited. */
  | { readonly type: "kept"; readonly from: string }
  /** They said how the words are spelled: the fix is on at once. */
  | { readonly type: "taught"; readonly from: string; readonly to: string }
  /** They switched a fix on or off. */
  | {
      readonly type: "switched";
      readonly from: string;
      readonly status: LearnedFixSwitch;
    };

/**
 * How two phrases compare: in lower case, curly apostrophes made straight,
 * single spaces between words.
 */
export const learnedFixKey = (phrase: string): string =>
  phrase.trim().toLowerCase().replaceAll("’", "'").replaceAll(/\s+/gu, " ");

/** Shorter words, in letters, are too likely to be other words. */
const MIN_SLIP_LETTERS = 4;
/** Letters of the longer side for each edit a slip may need beyond sounding alike. */
const LETTERS_PER_EDIT = 7;

/**
 * Spellings of one sound across the dictation languages, each compared as
 * the letter it maps to.
 */
const SOUNDS_ALIKE = new Map([
  ["sch", "s"],
  ["sh", "s"],
  ["sz", "s"],
  ["cz", "c"],
  ["rz", "r"],
  ["tz", "c"],
  ["ts", "c"],
  ["ph", "f"],
  ["th", "t"],
  ["ck", "k"],
  ["ue", "u"],
  ["oe", "o"],
  ["ae", "a"],
  ["w", "v"],
  ["y", "i"],
]);

/** The spellings, the longest first so "sch" is not read as "s" and "ch". */
const SOUND_SPELLINGS = new RegExp(
  [...SOUNDS_ALIKE.keys()]
    .toSorted((left, right) => right.length - left.length)
    .join("|"),
  "gu",
);

/** `folded` as it sounds: alike spellings made one, a doubled letter written once. */
const soundKey = (folded: string): string =>
  folded
    .replaceAll(
      SOUND_SPELLINGS,
      (spelling) =>
        SOUNDS_ALIKE.get(spelling) ?? panic("A spelling of a sound has none"),
    )
    .replaceAll(/(\p{L})\1+/gu, "$1");

/**
 * Whether dictated `from` written as `to` is plausibly a slip of speech
 * recognition, the same words misheard or misspelled ("Novak" as "Nowak",
 * "Libenska" as "Libeňská"), rather than other words the person chose
 * instead ("Sunday" for "Saturday", "include" for "exclude"). Case,
 * diacritics, apostrophes, hyphens and spaces never count; spellings of
 * one sound and doubled letters do not either. Beyond those, a slip needs
 * at least four letters on each side, no digits, no part of a word added or
 * dropped (as "ne" negates a Czech word), the same last letter (another
 * ending is another form or role: "smlouvy" for "smlouvě", "employer" for
 * "employee") and at most one edit for every seven letters, so a short word
 * allows none. Symmetric, so the slip turned back is one too.
 */
export const isPlausibleSlip = (from: string, to: string): boolean => {
  if (/\p{N}/u.test(`${from}${to}`)) {
    return false;
  }
  const a = fold(from.replaceAll(/\s+/gu, ""));
  const b = fold(to.replaceAll(/\s+/gu, ""));
  const lengths = [Array.from(a).length, Array.from(b).length];
  if (Math.min(...lengths) < MIN_SLIP_LETTERS) {
    return false;
  }
  if (soundKey(a) === soundKey(b)) {
    return true;
  }
  if (
    a.startsWith(b) ||
    b.startsWith(a) ||
    a.endsWith(b) ||
    b.endsWith(a) ||
    Array.from(a).at(-1) !== Array.from(b).at(-1)
  ) {
    return false;
  }
  return distance(a, b) <= Math.floor(Math.max(...lengths) / LETTERS_PER_EDIT);
};

/**
 * `fixes` after `changes`, in order. The most recently changed fix is last.
 * The limit holds after every change, so the result is the same however a
 * device splits the same changes into calls.
 */
export const applyLearnedFixChanges = (
  fixes: readonly LearnedFix[],
  changes: readonly LearnedFixChange[],
): LearnedFix[] => {
  let next = [...fixes];
  for (const change of changes) {
    next = withinLimit(applied(next, change));
  }
  return withinLimit(next);
};

/** `fixes` without the oldest not in use (else the oldest) beyond the limit. */
const withinLimit = (fixes: LearnedFix[]): LearnedFix[] => {
  const next = [...fixes];
  while (next.length > LEARNED_FIX_LIMIT) {
    // Only a fix that is on is in use; one switched off is not.
    const unused = next.findIndex(({ status }) => status !== "on");
    next.splice(Math.max(unused, 0), 1);
  }
  return next;
};

const applied = (
  fixes: readonly LearnedFix[],
  change: LearnedFixChange,
): LearnedFix[] => {
  const fromKey = learnedFixKey(change.from);
  const known = fixes.find((fix) => learnedFixKey(fix.from) === fromKey);
  switch (change.type) {
    case "corrected": {
      // Observed, not said: other words the person chose teach nothing.
      // A taught fix is deliberate and never checked.
      if (!isPlausibleSlip(change.from, change.to)) {
        return [...fixes];
      }
      const next = turnedBack(fixes, change);
      const current = next.find((fix) => learnedFixKey(fix.from) === fromKey);
      const updated: LearnedFix =
        current === undefined
          ? { from: change.from, to: change.to, seen: 1, status: "learning" }
          : sighted(current, change.to);
      return [...next.filter((fix) => fix !== current), updated];
    }
    case "kept": {
      return known === undefined
        ? [...fixes]
        : movedLast(fixes, known, contradicted(known));
    }
    case "taught": {
      const next = turnedBack(fixes, change);
      const current = next.find((fix) => learnedFixKey(fix.from) === fromKey);
      const taught: LearnedFix = {
        from: change.from,
        to: change.to,
        seen: (current?.seen ?? 0) + 1,
        status: "on",
      };
      return [...next.filter((fix) => fix !== current), taught];
    }
    case "switched": {
      return known === undefined
        ? [...fixes]
        : movedLast(fixes, known, {
            from: known.from,
            to: known.to,
            seen: known.seen,
            status: change.status,
          });
    }
    default: {
      change satisfies never;
      return panic("Unknown learned fix change");
    }
  }
};

/** `fixes` with `fix` replaced by `updated`, moved last when it changed. */
const movedLast = (
  fixes: readonly LearnedFix[],
  fix: LearnedFix,
  updated: LearnedFix,
): LearnedFix[] =>
  updated.status === fix.status
    ? [...fixes]
    : [...fixes.filter((each) => each !== fix), updated];

/**
 * A fix whose words the person turned back to what was dictated was wrong:
 * it is contradicted and, having just changed, moves last. A fix of case
 * alone compares as written, or its own correction would look like a
 * reversal.
 */
const turnedBack = (
  fixes: readonly LearnedFix[],
  { from, to }: { from: string; to: string },
): LearnedFix[] => {
  const unchanged: LearnedFix[] = [];
  const changed: LearnedFix[] = [];
  for (const fix of fixes) {
    const compared = caseOnly(fix) ? exactPhrase : learnedFixKey;
    const next =
      compared(fix.from) === compared(to) && compared(fix.to) === compared(from)
        ? contradicted(fix)
        : fix;
    (next.status === fix.status ? unchanged : changed).push(next);
  }
  return [...unchanged, ...changed];
};

const caseOnly = ({ from, to }: { from: string; to: string }): boolean =>
  learnedFixKey(from) === learnedFixKey(to);

/** Apostrophes stay as written, so a fix of an apostrophe alone is not its own reversal. */
const exactPhrase = (phrase: string): string =>
  phrase.trim().replaceAll(/\s+/gu, " ");

const contradicted = (fix: LearnedFix): LearnedFix =>
  fix.status === "off"
    ? fix
    : { from: fix.from, to: fix.to, seen: fix.seen, status: "contradicted" };

/** A fix seen corrected again: the same way counts, another way contradicts it. */
const sighted = (fix: LearnedFix, to: string): LearnedFix => {
  if (fix.to !== to) {
    return contradicted(fix);
  }
  const seen = fix.seen + 1;
  return {
    from: fix.from,
    to: fix.to,
    seen,
    status:
      fix.status === "learning" && seen >= SIGHTINGS_TO_APPLY
        ? "on"
        : fix.status,
  };
};
