import { Result } from "better-result";
import { realpathSync } from "node:fs";
import path from "node:path";

import {
  type ChatLocalRunApprovalField,
  type ChatLocalRunApprovalGrant,
  type ChatLocalRunKnownApprovalScope,
  fitsLocalRunApproval,
} from "@stll/api-contract/chat-local-run-approval-paths";
import {
  CHAT_LOCAL_RUN_TOOL_NAMES,
  isChatLocalRunToolName,
  parseChatLocalRunToolCall,
} from "@stll/api-contract/chat-local-run-tool";

import type { HarnessToolCall } from "./events";
import { runRelativePath } from "./step-output";
import { HARNESS_TOOL_NAMES } from "./tool-parts";

/**
 * The files and folders a call touches: the one list an adapter decides on
 * and an approval shows. Each path is read against the folder its call works
 * in and followed through links before it is named, so two different files
 * never share a name, and a link reads as the place it leads to.
 */
export type TouchedPath =
  /** `path` is absolute, with every link on the way followed. */
  | { type: "located"; path: string }
  /** Where `path` leads is unknown: it stays as the call gave it. */
  | { type: "unplaced"; path: string }
  /** Every place `path` matches, a pattern read against the call's folder. */
  | { type: "pattern"; path: string };

/** The path rules and the links a walk goes by: this computer's, by default. */
export type PathSystem = {
  pathApi: typeof path.posix;
  /** The real path of what exists at `file`; `null` when nothing does. */
  realPath: (file: string) => string | null;
};

const THIS_COMPUTER: PathSystem = {
  pathApi: path,
  realPath: (file) => {
    const real = Result.try(() => realpathSync.native(file));
    return Result.isOk(real) ? real.value : null;
  },
};

/** A backslash separates folders on Windows only; elsewhere names hold it. */
const partsOf = (names: string, { sep }: PathSystem["pathApi"]) =>
  names.split(sep === "\\" ? /[\\/]+/u : /\/+/u).filter((part) => part !== "");

/**
 * Whether `root` is one place whatever the current folder or drive: Windows
 * also has roots that are not (`C:`, and a lone separator).
 */
const isWholeRoot = (root: string, { sep }: PathSystem["pathApi"]) =>
  sep === "\\" ? /^(?:[A-Za-z]:|[\\/]{2}.+)[\\/]$/u.test(root) : root === sep;

/**
 * `file` with every link resolved: the real path of its nearest existing
 * ancestor, then the rest as written, so a file not made yet resolves too.
 */
export const followedPath = (
  file: string,
  system: PathSystem = THIS_COMPUTER,
): string | null => {
  const { pathApi, realPath } = system;
  // The root is taken whole: a drive or a share is not a folder to walk.
  const { root } = pathApi.parse(file);
  if (!isWholeRoot(root, pathApi)) {
    return null;
  }
  // Each part is taken in the order the file system walks it: a link is
  // followed before a `..` after it climbs out of where the link leads.
  let current = realPath(root) ?? root;
  let missing = false;
  for (const part of partsOf(file.slice(root.length), pathApi)) {
    if (part === ".") {
      continue;
    }
    if (part === "..") {
      // Past a part that does not exist, where `..` leads is unknown.
      if (missing) {
        return null;
      }
      current = pathApi.dirname(current);
      continue;
    }
    const next = pathApi.join(current, part);
    const real: string | null = missing ? null : realPath(next);
    missing = real === null;
    current = real ?? next;
  }
  return current;
};

/**
 * `given` read against `cwd`, joined as written: resolving `..` by name first
 * could skip a link. One with a root of its own stays, whole or not.
 */
const readAgainst = (
  given: string,
  cwd: string | null,
  { parse, sep }: PathSystem["pathApi"],
) =>
  cwd === null || parse(given).root !== "" ? given : `${cwd}${sep}${given}`;

/**
 * `paths` as the places they lead to, each once. A relative one is read
 * against `cwd`, the folder the call works in; with none known it stays
 * unplaced.
 */
export const touchedPaths = (
  paths: readonly string[],
  cwd: string | null,
  system: PathSystem = THIS_COMPUTER,
): TouchedPath[] => {
  const touched = new Map<string, TouchedPath>();
  for (const given of paths) {
    if (given === "") {
      continue;
    }
    const located = followedPath(
      readAgainst(given, cwd, system.pathApi),
      system,
    );
    const entry: TouchedPath =
      located === null
        ? { type: "unplaced", path: given }
        : { type: "located", path: located };
    touched.set(`${entry.type}:${entry.path}`, entry);
  }
  return [...touched.values()];
};

/**
 * Every place `pattern` matches, as one entry: the folders before its first
 * wildcard are followed through links, the rest stays as written. Where a
 * `..` climbs out of a folder that is not there, or of whatever a wildcard
 * matched, the place is unknown and the pattern stays as asked.
 */
export const touchedPattern = (
  pattern: string,
  cwd: string,
  system: PathSystem = THIS_COMPUTER,
): TouchedPath => {
  const { pathApi } = system;
  const absolute = readAgainst(pattern, cwd, pathApi);
  const { root } = pathApi.parse(absolute);
  const parts = partsOf(absolute.slice(root.length), pathApi);
  const wild = parts.findIndex((part) => /[*?[{]/u.test(part));
  const fixed = wild === -1 ? parts.length : wild;
  const folder = followedPath(
    `${root}${parts.slice(0, fixed).join(pathApi.sep)}`,
    system,
  );
  const rest = parts.slice(fixed);
  return folder === null || rest.includes("..")
    ? { type: "unplaced", path: pattern }
    : { type: "pattern", path: pathApi.join(folder, rest.join(pathApi.sep)) };
};

const PATH_FIELDS = [
  "path",
  "file_path",
  "filePath",
  "abs_path",
  "AbsolutePath",
  "notebook_path",
  "paths",
  "files",
  "file_paths",
  "filePaths",
] as const;

/** The paths a tool's input names, by the fields agents give them in. */
export const inputPaths = (input: unknown): string[] =>
  typeof input === "object" && input !== null
    ? PATH_FIELDS.flatMap((field) => {
        const value: unknown = Reflect.get(input, field);
        if (typeof value === "string") {
          return [value];
        }
        return Array.isArray(value)
          ? value.filter((entry) => typeof entry === "string")
          : [];
      })
    : [];

/** `input` with each path its fields name put through `change`. */
export const withInputPaths = (
  input: unknown,
  change: (path: string) => string,
): unknown => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return input;
  }
  const changed = (value: unknown) =>
    typeof value === "string" ? change(value) : value;
  const fields: ReadonlySet<string> = new Set(PATH_FIELDS);
  return Object.fromEntries(
    Object.entries(input).map(([field, value]: [string, unknown]) => {
      if (!fields.has(field)) {
        return [field, value];
      }
      return [
        field,
        Array.isArray(value) ? value.map(changed) : changed(value),
      ];
    }),
  );
};

/**
 * Characters that would hide or reorder part of a name, or pass for its plain
 * space: controls, line breaks, format marks and every other space, but for
 * the joiners some scripts are written with. Each is spelled out, and a backslash that would read as such a spelling is
 * doubled, so no two paths come out the same.
 */
const UNSEEN = /(?![ \u200C\u200D])[\p{Cc}\p{Cf}\p{Z}]/gu;
const AMBIGUOUS_BACKSLASHES =
  /\\+(?=u\{|(?![ \u200C\u200D])[\p{Cc}\p{Cf}\p{Z}])/gu;

const spelledOut = (name: string) =>
  name
    .replaceAll(AMBIGUOUS_BACKSLASHES, (run) => `${run}${run}`)
    .replaceAll(
      UNSEEN,
      (found) => `\\u{${(found.codePointAt(0) ?? 0).toString(16)}}`,
    );

/** A text's own lines and tabs are drawn as they are, the rest spelled. */
const wholeText = (whole: string) =>
  whole
    .split(/([\n\t])/u)
    .map((part) => (part === "\n" || part === "\t" ? part : spelledOut(part)))
    .join("");

/** Marks a name whose folder is unknown, so it never reads as the run's own. */
const UNPLACED_PREFIX = "…/";

/**
 * `touched` as the person asked reads it: relative to the run's folder inside
 * it, else the whole path.
 */
export const approvalPathNames = (
  touched: readonly TouchedPath[],
  workspaceDir: string,
  system: PathSystem = THIS_COMPUTER,
): string[] => {
  const { pathApi } = system;
  const workspace = followedPath(workspaceDir, system) ?? workspaceDir;
  return touched.map((entry) => {
    if (entry.type === "unplaced") {
      // One with a root already reads as outside the run's folder.
      return spelledOut(
        pathApi.parse(entry.path).root !== ""
          ? entry.path
          : `${UNPLACED_PREFIX}${entry.path}`,
      );
    }
    const name = runRelativePath(entry.path, workspace, pathApi);
    return spelledOut(name.startsWith(UNPLACED_PREFIX) ? `./${name}` : name);
  });
};

/** What an approval allows beyond its one action, and by which answer. */
export type ApprovalGrant = Pick<ChatLocalRunApprovalGrant, "by"> &
  (
    | { type: "folder"; folder: TouchedPath }
    | { type: "tool" | "rule"; name: string }
  );

/** What an approval is asked about, as its adapter decided on it. */
export type AskedAction = {
  toolCall: HarnessToolCall;
  paths: readonly TouchedPath[];
  /** What the call was given that its step does not show (`unshownFields`). */
  fields: readonly ChatLocalRunApprovalField[];
  grants: readonly ApprovalGrant[];
};

/** Every text a step's kept input holds, at any depth. */
const textsIn = (value: unknown): string[] => {
  if (typeof value === "string") {
    return [value];
  }
  return typeof value === "object" && value !== null
    ? Object.values(value).flatMap(textsIn)
    : [];
};

const fieldText = (value: unknown): string => {
  if (value === undefined || value === null) {
    return "";
  }
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
};

/**
 * What a native call was given, `given`, that chat would not show of it: a
 * tool with no display of its own is only a name there, and a display cuts
 * what is long and leaves out what it does not know. A path stands in the
 * approval's own list, and a change's contents in its diff. A tool of a
 * connected server carries its arguments whole and leaves nothing out.
 */
export const unshownFields = ({
  toolCall: { name, input },
  given,
  paths,
  workspaceDir,
}: {
  toolCall: HarnessToolCall;
  given: unknown;
  paths: readonly TouchedPath[];
  workspaceDir: string;
}): ChatLocalRunApprovalField[] => {
  if (
    !isChatLocalRunToolName(name) ||
    name === CHAT_LOCAL_RUN_TOOL_NAMES.fileChange
  ) {
    return [];
  }
  const shown = new Set([
    ...textsIn(parseChatLocalRunToolCall(name, input)?.input),
    // A command is carried whole beside these.
    ...(name === CHAT_LOCAL_RUN_TOOL_NAMES.commandExecution
      ? textsIn(input)
      : []),
  ]);
  const listed = new Set(approvalPathNames(paths, workspaceDir));
  const pathFields: ReadonlySet<string> = new Set(PATH_FIELDS);
  const isListed = (value: unknown) =>
    textsIn(value).every((file) =>
      approvalPathNames(touchedPaths([file], workspaceDir), workspaceDir).every(
        (named) => listed.has(named),
      ),
    );
  const relative = withInputPaths(given, (file) =>
    runRelativePath(file, workspaceDir),
  );
  const entries =
    typeof relative === "object" && relative !== null
      ? Object.entries(relative)
      : [["input", relative] as const];
  const cut = textsIn(input).filter((value) => !shown.has(value));
  return [
    ...entries.flatMap(([field, value]: readonly [string, unknown]) =>
      pathFields.has(field) && isListed(value) ? [] : [{ field, value }],
    ),
    // A name or title the harness gave beside the input.
    ...cut
      .filter((value) => !textsIn(relative).includes(value))
      .map((value) => ({ field: "name", value })),
  ].flatMap(({ field, value }) => {
    const whole = fieldText(value);
    return whole === "" || shown.has(whole)
      ? []
      : [{ name: spelledOut(field) || "input", value: wholeText(whole) }];
  });
};

const askedCommand = ({ name, input }: HarnessToolCall): string | null => {
  if (
    name !== HARNESS_TOOL_NAMES.commandExecution ||
    typeof input !== "object" ||
    input === null
  ) {
    return null;
  }
  const command: unknown = Reflect.get(input, "command");
  return typeof command === "string" ? wholeText(command) : null;
};

/** All an approval of `asked` lets happen, as the person asked reads it. */
export const approvalScope = (
  { toolCall, paths, fields, grants }: AskedAction,
  workspaceDir: string,
): ChatLocalRunKnownApprovalScope => ({
  type: "known",
  paths: approvalPathNames(paths, workspaceDir),
  command: askedCommand(toolCall),
  fields: [...fields],
  grants: grants.flatMap((grant): ChatLocalRunApprovalGrant[] =>
    grant.type === "folder"
      ? approvalPathNames([grant.folder], workspaceDir).map((name) => ({
          type: grant.type,
          by: grant.by,
          name,
        }))
      : [{ type: grant.type, by: grant.by, name: spelledOut(grant.name) }],
  ),
});

/**
 * Whether an approval can show all of `asked`. One that cannot is declined by
 * its adapter, never asked with some of it left out.
 */
export const canShowAll = (asked: AskedAction, workspaceDir: string): boolean =>
  fitsLocalRunApproval(approvalScope(asked, workspaceDir));

/**
 * What an approval was asked about, held until its answer: `read` says the
 * same thing of the action as it stands now, links followed again. An
 * approval is given only while the two agree.
 */
export type AskedAbout = { shown: string; read: () => string };

export const askedAbout = (current: () => unknown): AskedAbout => {
  const read = () => JSON.stringify(current());
  return { shown: read(), read };
};

export const isStillAsked = ({ shown, read }: AskedAbout) => read() === shown;
