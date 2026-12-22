import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_TOOL_LIMITS,
  chatLocalRunShownText,
} from "./chat-local-run-tool";
import type { DESKTOP_RUNNER_APPROVAL_DECISIONS } from "./desktop-runner-answers";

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

/** The longest command an approval carries: a longer one is declined. */
export const CHAT_LOCAL_RUN_APPROVAL_COMMAND_MAX_LENGTH = 20_000;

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

/** The answers that can allow more than the one action. */
export const CHAT_LOCAL_RUN_GRANTING_ANSWERS = [
  "approve",
  "approve_for_session",
] as const satisfies readonly (typeof DESKTOP_RUNNER_APPROVAL_DECISIONS)[number][];

/**
 * What an approval allows beyond its one action:
 *
 * - `folder`: everything inside the folder `name`.
 * - `tool`: every use of the tool `name`.
 * - `rule`: every action the harness's own rule `name` matches.
 *
 * `by` is the answer that gives it: any approval, or only one for the
 * conversation.
 */
const approvalGrantSchema = v.object({
  type: v.picklist(["folder", "tool", "rule"]),
  by: v.picklist(CHAT_LOCAL_RUN_GRANTING_ANSWERS),
  name: v.pipe(v.string(), v.nonEmpty()),
});
export type ChatLocalRunApprovalGrant = v.InferOutput<
  typeof approvalGrantSchema
>;

const fieldTexts = (
  fields: readonly { readonly name: string; readonly value: string }[],
) => fields.flatMap(({ name, value }) => [name, value]);

/** One value a call was given, by the harness's own name for it, whole. */
const approvalFieldSchema = v.object({
  name: v.pipe(v.string(), v.nonEmpty()),
  value: v.pipe(v.string(), v.nonEmpty()),
});
export type ChatLocalRunApprovalField = v.InferOutput<
  typeof approvalFieldSchema
>;

const knownScopeSchema = v.object({
  type: v.literal("known"),
  /** Every file and folder the action touches. */
  paths: chatLocalRunApprovalPathsSchema,
  /**
   * The command it runs, whole; `null` for an action that runs none, and once
   * the request closed, since nobody decides on it any more.
   */
  command: v.nullable(
    v.pipe(
      v.string(),
      v.maxLength(2 * CHAT_LOCAL_RUN_APPROVAL_COMMAND_MAX_LENGTH),
    ),
  ),
  /**
   * What the action was given that its step does not show: all of it for a
   * tool with no display of its own, else what that display cuts or leaves
   * out. None once the request closed.
   */
  fields: v.pipe(
    v.array(approvalFieldSchema),
    v.maxLength(CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.count),
    v.check(
      (fields) =>
        charactersOf(fieldTexts(fields)) <=
        2 * CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.characters,
      "The approval's fields fit their bound",
    ),
  ),
  grants: v.pipe(
    v.array(approvalGrantSchema),
    v.maxLength(CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.count),
    v.check(
      (grants) =>
        charactersOf(grants.map(({ name }) => name)) <=
        2 * CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.characters,
      "The approval's grants fit their bound",
    ),
  ),
});
export type ChatLocalRunKnownApprovalScope = v.InferOutput<
  typeof knownScopeSchema
>;

/**
 * Everything an approval lets happen. `unknown` is an ask that did not say,
 * which a card states instead of reading as an action that touches nothing.
 */
export const chatLocalRunApprovalScopeSchema = v.variant("type", [
  knownScopeSchema,
  v.object({ type: v.literal("unknown") }),
]);
export type ChatLocalRunApprovalScope = v.InferOutput<
  typeof chatLocalRunApprovalScopeSchema
>;

/** Whether an approval can carry all of `scope`: else nobody is asked. */
export const fitsLocalRunApproval = ({
  paths,
  command,
  fields,
  grants,
}: ChatLocalRunKnownApprovalScope): boolean => {
  const names = [
    ...paths,
    ...grants.map(({ name }) => name),
    ...fieldTexts(fields),
  ];
  return (
    paths.length + grants.length + fields.length <=
      CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.count &&
    charactersOf(names) <= CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.characters &&
    (command?.length ?? 0) <= CHAT_LOCAL_RUN_APPROVAL_COMMAND_MAX_LENGTH
  );
};

/** Whether a step's own line leaves out part of `command`. */
export const isLocalRunCommandShortened = (command: string): boolean =>
  chatLocalRunShownText(command, CHAT_LOCAL_RUN_TOOL_LIMITS.command) !==
  command.trimStart();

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
