import type { TimeEntryReviewTarget } from "@/lib/workspaces/mutations/time-entries";

type Versions = ReadonlyMap<string, TimeEntryReviewTarget["updatedAt"]>;

/**
 * What the main button of a list acts on. It changes only when the person
 * checks, unchecks or clears, or their own action settles what they chose:
 * never because the list was read again.
 */
export type ReviewChoice =
  | { type: "all" }
  /** Each checked entry with the version that was on screen. */
  | { type: "entries"; versions: Versions };

export const EVERY_ENTRY: ReviewChoice = { type: "all" };

const choiceOf = (versions: Versions): ReviewChoice =>
  versions.size === 0 ? EVERY_ENTRY : { type: "entries", versions };

type CheckedOptions = {
  entry: TimeEntryReviewTarget;
  value: boolean;
  /** The list as shown; choosing again lets go of what left it. */
  rows: readonly TimeEntryReviewTarget[];
};

export const withChecked = (
  choice: ReviewChoice,
  { entry, value, rows }: CheckedOptions,
): ReviewChoice => {
  const shown = new Set(rows.map(({ id }) => id));
  const versions = new Map(
    choice.type === "all"
      ? []
      : [...choice.versions].filter(([id]) => shown.has(id)),
  );
  if (value) {
    versions.set(entry.id, entry.updatedAt);
  } else {
    versions.delete(entry.id);
  }
  return choiceOf(versions);
};

/**
 * After the person's own action went through for these versions. The same entry
 * in another version is another decision, and stays chosen.
 */
export const withoutSettled = (
  choice: ReviewChoice,
  settled: readonly TimeEntryReviewTarget[],
): ReviewChoice =>
  choice.type === "all"
    ? choice
    : choiceOf(
        new Map(
          [...choice.versions].filter(
            ([id, version]) =>
              !settled.some(
                (entry) => entry.id === id && entry.updatedAt === version,
              ),
          ),
        ),
      );

export const isChosen = (
  choice: ReviewChoice,
  { id, updatedAt }: TimeEntryReviewTarget,
): boolean =>
  choice.type === "entries" &&
  choice.versions.has(id) &&
  choice.versions.get(id) === updatedAt;

/** Checked in a version that is no longer the one shown. */
export const isChosenBefore = (
  choice: ReviewChoice,
  entry: TimeEntryReviewTarget,
): boolean =>
  choice.type === "entries" &&
  choice.versions.has(entry.id) &&
  !isChosen(choice, entry);

/** What a press of the main button acts on now. */
export const targetsOf = <Row extends TimeEntryReviewTarget>(
  choice: ReviewChoice,
  rows: readonly Row[],
): readonly Row[] =>
  choice.type === "all" ? rows : rows.filter((row) => isChosen(choice, row));

/** Whether every chosen entry has left the list. */
export const hasLeft = (
  choice: ReviewChoice,
  rows: readonly TimeEntryReviewTarget[],
): boolean =>
  choice.type === "entries" && !rows.some(({ id }) => choice.versions.has(id));
