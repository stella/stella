/** A dictated text cleaned up by stella AI. */
export type Cleaned = {
  /** As stella wrote it. */
  readonly base: string;
  /** The transcript it was written from. */
  readonly from: string;
  /** As the person left it. */
  readonly text: string;
  /** Counts the cleanups: each one opens the editor anew. */
  readonly revision: number;
};

/** A dictated text as it stands on its screen, the one place that has it. */
export type DictationDraft = {
  /** The transcript as it was heard, and as the person left it. */
  readonly heard: string;
  readonly raw: string;
  readonly cleaned: Cleaned | null;
  readonly version: "polished" | "raw";
  /** Texts that left the screen whole: copied, or taken by another app. */
  readonly taken: readonly string[];
};

/** The text on the screen now. */
export const shownText = ({ cleaned, raw, version }: DictationDraft): string =>
  cleaned !== null && version === "polished" ? cleaned.text : raw;

/**
 * Whether the text shown, going somewhere that closes the screen, leaves
 * corrections to the other version behind.
 */
export const leavesEditsBehind = (draft: DictationDraft): boolean =>
  losesText({ ...draft, taken: [...draft.taken, shownText(draft)] });

/**
 * Whether leaving the screen would lose something: the text shown, or the
 * person's corrections to the version beside it, with no copy elsewhere. A
 * transcript lives on in the clean text written from it.
 */
export const losesText = (draft: DictationDraft): boolean => {
  const { cleaned, heard, raw, taken } = draft;
  const lost = (text: string) => text.trim() !== "" && !taken.includes(text);
  return (
    lost(shownText(draft)) ||
    (cleaned !== null && cleaned.text !== cleaned.base && lost(cleaned.text)) ||
    (raw !== heard && raw !== cleaned?.from && lost(raw))
  );
};
