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

/** Lines of a field that its bound left out: a card says how many. */
const hiddenLinesSchema = v.pipe(v.number(), v.integer(), v.minValue(0));

export const CHAT_LOCAL_RUN_APPROVAL_CHANGE_KINDS = [
  "add",
  "update",
  "delete",
  "move",
] as const;

/**
 * One thing a call was given:
 *
 * - `value`: an argument, by the harness's own name for it.
 * - `change`: what a file change does to one file, and its diff; empty where
 *   the harness gave none. `path` and `movedTo` are names of the scope's
 *   `paths`.
 */
const approvalFieldSchema = v.variant("type", [
  v.object({
    type: v.literal("value"),
    name: v.pipe(v.string(), v.nonEmpty()),
    value: v.string(),
    hiddenLines: hiddenLinesSchema,
  }),
  v.object({
    type: v.literal("change"),
    kind: v.picklist(CHAT_LOCAL_RUN_APPROVAL_CHANGE_KINDS),
    path: v.pipe(v.string(), v.nonEmpty()),
    movedTo: v.nullable(v.pipe(v.string(), v.nonEmpty())),
    content: v.string(),
    hiddenLines: hiddenLinesSchema,
  }),
]);
export type ChatLocalRunApprovalField = v.InferOutput<
  typeof approvalFieldSchema
>;
export type ChatLocalRunApprovalChange = Extract<
  ChatLocalRunApprovalField,
  { type: "change" }
>;
export type ChatLocalRunApprovalValue = Extract<
  ChatLocalRunApprovalField,
  { type: "value" }
>;

const changeOf = (field: ChatLocalRunApprovalField) =>
  field.type === "change" ? [field] : [];
const valueOf = (field: ChatLocalRunApprovalField) =>
  field.type === "value" ? [field] : [];

const changeNames = ({ path, movedTo }: ChatLocalRunApprovalChange) =>
  movedTo === null ? [path] : [path, movedTo];

/** The texts of `fields`. A change's names count as the scope's paths. */
const fieldTexts = (fields: readonly ChatLocalRunApprovalField[]) =>
  fields.flatMap((field) =>
    field.type === "value" ? [field.name, field.value] : [field.content],
  );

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
   * tool with no display of its own, each change for one that writes files,
   * else what its display cuts or leaves out. None once the request closed.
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
    v.check(
      (fields) =>
        charactersOf(fields.flatMap(changeOf).flatMap(changeNames)) <=
        2 * CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.characters,
      "The approval's changes fit their bound",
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
  /**
   * Set where the coding agent itself decides what it remembers from an
   * approval for the conversation, so no grant can say it. `option` is the
   * agent's own name for that answer, if it has one.
   */
  lasting: v.nullable(
    v.object({
      option: v.nullable(
        v.pipe(
          v.string(),
          v.nonEmpty(),
          v.maxLength(2 * CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.characters),
        ),
      ),
    }),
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

/**
 * Whether an approval can carry all of `scope`, and its reader takes it: else
 * nobody is asked.
 */
export const fitsLocalRunApproval = (
  scope: ChatLocalRunKnownApprovalScope,
): boolean => {
  const { paths, command, fields, grants, lasting } = scope;
  const names = [
    ...paths,
    ...grants.map(({ name }) => name),
    ...fieldTexts(fields),
    lasting?.option ?? "",
  ];
  return (
    paths.length + grants.length + fields.flatMap(valueOf).length <=
      CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.count &&
    charactersOf(names) <= CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.characters &&
    (command?.length ?? 0) <= CHAT_LOCAL_RUN_APPROVAL_COMMAND_MAX_LENGTH &&
    v.is(knownScopeSchema, scope)
  );
};

/** Whether a step's own line leaves out part of `command`. */
export const isLocalRunCommandShortened = (command: string): boolean =>
  chatLocalRunShownText(command, CHAT_LOCAL_RUN_TOOL_LIMITS.command) !==
  command.trimStart();

/**
 * What a card shows of `files` (its paths, or its changes), and how many it
 * leaves for the person to open.
 */
export const localRunApprovalPathsView = <File>(
  files: readonly File[],
  extent: "first" | "all",
): { shown: readonly File[]; more: number } => {
  const shown =
    extent === "all"
      ? files
      : files.slice(0, CHAT_LOCAL_RUN_APPROVAL_PATHS_SHOWN);
  return { shown, more: files.length - shown.length };
};

/**
 * What a card lists of an action: each change with the file it is about, then
 * the paths no change names, so every file stands on the card once.
 */
export const localRunApprovalListing = ({
  fields,
  paths,
}: Pick<ChatLocalRunKnownApprovalScope, "fields" | "paths">): {
  changes: readonly ChatLocalRunApprovalChange[];
  values: readonly ChatLocalRunApprovalValue[];
  paths: readonly string[];
} => {
  const changes = fields.flatMap(changeOf);
  const named = new Set(changes.flatMap(changeNames));
  return {
    changes,
    values: fields.flatMap(valueOf),
    paths: paths.filter((path) => !named.has(path)),
  };
};
