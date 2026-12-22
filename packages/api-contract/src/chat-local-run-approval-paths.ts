import * as v from "valibot";

/**
 * The files and folders an approval of a local run touches, as the person
 * asked sees them. The list travels whole or the action is declined before
 * anyone is asked: no reader ever has fewer names than the decision had, and
 * a card that shows only the first says how many follow.
 */

/** What one approval may name: more is declined on the computer. */
export const CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS = {
  count: 500,
  /** The names' characters together. */
  characters: 32_000,
} as const;

/** The names a card shows before the rest is asked for. */
export const CHAT_LOCAL_RUN_APPROVAL_PATHS_SHOWN = 10;

const charactersOf = (paths: readonly string[]) =>
  paths.reduce((total, path) => total + path.length, 0);

export const fitsLocalRunApproval = (paths: readonly string[]): boolean =>
  paths.length <= CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.count &&
  charactersOf(paths) <= CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.characters;

/**
 * The computer counts before its skill filter renames a skill's folder, which
 * may lengthen a name, so a reader takes twice as many characters.
 */
export const chatLocalRunApprovalPathsSchema = v.pipe(
  v.array(v.pipe(v.string(), v.nonEmpty())),
  v.maxLength(CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.count),
  v.check(
    (paths) =>
      charactersOf(paths) <= 2 * CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.characters,
    "The approval's paths fit their bound",
  ),
);

/** What a card shows of `paths`, and how many it leaves for the person to open. */
export const localRunApprovalPathsView = (
  paths: readonly string[],
  extent: "first" | "all",
): { shown: readonly string[]; more: number } => {
  const shown =
    extent === "all"
      ? paths
      : paths.slice(0, CHAT_LOCAL_RUN_APPROVAL_PATHS_SHOWN);
  return { shown, more: paths.length - shown.length };
};
