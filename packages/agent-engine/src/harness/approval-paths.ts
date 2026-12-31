import { Result } from "better-result";
import { realpathSync } from "node:fs";
import path from "node:path";

import {
  CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS,
  type ChatLocalRunApprovalChange,
  type ChatLocalRunApprovalField,
  type ChatLocalRunApprovalGrant,
  type ChatLocalRunKnownApprovalScope,
  fitsLocalRunApproval,
} from "@stll/api-contract/chat-local-run-approval-paths";
import {
  spelledOutName,
  spelledOutText,
} from "@stll/api-contract/chat-local-run-shown-text";
import { chatLocalRunShownText } from "@stll/api-contract/chat-local-run-tool";

import type { HarnessToolCall } from "./events";
import { isPlacedByReader, runRelativePath } from "./step-output";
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
 * could skip a link. One with a root of its own stays, whole or not. `null`
 * where only its reader knows the place.
 */
const readAgainst = (
  given: string,
  cwd: string | null,
  { parse, sep }: PathSystem["pathApi"],
): string | null => {
  if (isPlacedByReader(given)) {
    return null;
  }
  return cwd === null || parse(given).root !== ""
    ? given
    : `${cwd}${sep}${given}`;
};

/** The place `given` leads to, read against `cwd`; unknown for no path. */
export const touchedPath = (
  given: string,
  cwd: string | null,
  system: PathSystem = THIS_COMPUTER,
): TouchedPath => {
  const read = given === "" ? null : readAgainst(given, cwd, system.pathApi);
  const located = read === null ? null : followedPath(read, system);
  return located === null
    ? { type: "unplaced", path: given }
    : { type: "located", path: located };
};

/** Whether `touched` is known to be there already. */
export const isThere = (
  touched: TouchedPath,
  { realPath }: PathSystem = THIS_COMPUTER,
): boolean => touched.type === "located" && realPath(touched.path) !== null;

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
    const entry = touchedPath(given, cwd, system);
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
  if (absolute === null) {
    return { type: "unplaced", path: pattern };
  }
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

export const PATH_FIELDS = [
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
      // One with a root, or placed by its reader, already reads as outside the
      // run's folder.
      return spelledOutName(
        pathApi.parse(entry.path).root !== "" || isPlacedByReader(entry.path)
          ? entry.path
          : `${UNPLACED_PREFIX}${entry.path}`,
      );
    }
    const name = runRelativePath(entry.path, workspace, pathApi);
    return spelledOutName(
      name.startsWith(UNPLACED_PREFIX) ? `./${name}` : name,
    );
  });
};

/** What an approval allows beyond its one action, and by which answer. */
export type ApprovalGrant = Pick<ChatLocalRunApprovalGrant, "by"> &
  (
    | { type: "folder"; folder: TouchedPath }
    | { type: "tool" | "rule"; name: string }
  );

/**
 * One thing a call was given, as it was given: the scope names its paths,
 * spells out its texts and cuts the ones it need not show whole.
 */
export type ApprovalField =
  /** `part`: shown as far as it fits, with how many lines are left out. */
  | { type: "value"; name: string; value: string; shows: "whole" | "part" }
  | {
      type: "change";
      kind: ChatLocalRunApprovalChange["kind"];
      path: TouchedPath;
      movedTo: TouchedPath | null;
      /** The file's diff; empty where the harness gave none. */
      content: string;
    };

/** What an approval is asked about, as its adapter decided on it. */
export type AskedAction = {
  toolCall: HarnessToolCall;
  paths: readonly TouchedPath[];
  /** What the call was given that its step does not show. */
  fields: readonly ApprovalField[];
  grants: readonly ApprovalGrant[];
  /** Set where the agent decides what an approval for the session covers. */
  lasting: ChatLocalRunKnownApprovalScope["lasting"];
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
  return typeof command === "string" ? spelledOutText(command) : null;
};

const charactersIn = (texts: readonly string[]) =>
  texts.reduce((total, text) => total + text.length, 0);

type ShownPart = { text: string; hiddenLines: number };

/**
 * `text` as far as `room` characters go, in whole lines, and how many lines
 * that leaves out. A first line too long for it is shown as far as it fits
 * and counts as left out.
 */
const shownPart = (text: string, room: number): ShownPart => {
  if (text.length <= room) {
    return { text, hiddenLines: 0 };
  }
  const lines = text.replace(/\n$/u, "").split("\n");
  let shown = 0;
  let used = 0;
  for (const line of lines) {
    if (used + line.length > room) {
      break;
    }
    used += line.length + 1;
    shown += 1;
  }
  const start = room < 1 ? "" : chatLocalRunShownText(text, room);
  return {
    text: shown === 0 ? start : lines.slice(0, shown).join("\n"),
    hiddenLines: lines.length - shown,
  };
};

/**
 * `texts` within `room` characters together. Each has an even share, and what
 * a short one leaves of its own goes to the longer ones, so one long file
 * never takes the place of the others.
 */
const shownParts = (texts: readonly string[], room: number): ShownPart[] => {
  const parts = new Map<number, ShownPart>();
  let left = Math.max(0, room);
  const shortestFirst = texts
    .map((text, index) => ({ text, index }))
    .toSorted((one, other) => one.text.length - other.text.length);
  for (const [at, { text, index }] of shortestFirst.entries()) {
    const part = shownPart(
      text,
      Math.floor(left / (shortestFirst.length - at)),
    );
    left -= part.text.length;
    parts.set(index, part);
  }
  return texts.map((text, index) => parts.get(index) ?? shownPart(text, 0));
};

/** `fields` as the person asked reads them, within `room` characters. */
const shownFields = (
  fields: readonly ApprovalField[],
  workspaceDir: string,
  room: number,
): ChatLocalRunApprovalField[] => {
  const texts = fields.map((field) =>
    spelledOutText(field.type === "value" ? field.value : field.content),
  );
  const isCut = (field: ApprovalField) =>
    field.type === "change" || field.shows === "part";
  const kept = fields.flatMap((field, index) => [
    ...(field.type === "value" ? [spelledOutName(field.name)] : []),
    ...(isCut(field) ? [] : [texts[index] ?? ""]),
  ]);
  const parts = shownParts(
    texts.map((text, index) => {
      const field = fields[index];
      return field !== undefined && isCut(field) ? text : "";
    }),
    room - charactersIn(kept),
  );
  return fields.flatMap((field, index): ChatLocalRunApprovalField[] => {
    const whole = { text: texts[index] ?? "", hiddenLines: 0 };
    const { text, hiddenLines } = isCut(field)
      ? (parts[index] ?? whole)
      : whole;
    if (field.type === "value") {
      return [
        {
          type: field.type,
          name: spelledOutName(field.name),
          value: text,
          hiddenLines,
        },
      ];
    }
    const [name = "", movedTo = null] = approvalPathNames(
      field.movedTo === null ? [field.path] : [field.path, field.movedTo],
      workspaceDir,
    );
    return [
      {
        type: field.type,
        kind: field.kind,
        path: name,
        movedTo,
        content: text,
        hiddenLines,
      },
    ];
  });
};

/** All an approval of `asked` lets happen, as the person asked reads it. */
export const approvalScope = (
  { toolCall, paths, fields, grants, lasting }: AskedAction,
  workspaceDir: string,
): ChatLocalRunKnownApprovalScope => {
  const named = approvalPathNames(paths, workspaceDir);
  const given = grants.flatMap((grant): ChatLocalRunApprovalGrant[] =>
    grant.type === "folder"
      ? approvalPathNames([grant.folder], workspaceDir).map((name) => ({
          type: grant.type,
          by: grant.by,
          name,
        }))
      : [{ type: grant.type, by: grant.by, name: spelledOutName(grant.name) }],
  );
  // A name of nothing is none.
  const option = spelledOutName(lasting?.option ?? "") || null;
  return {
    type: "known",
    paths: named,
    command: askedCommand(toolCall),
    fields: shownFields(
      fields,
      workspaceDir,
      CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.characters -
        charactersIn([
          ...named,
          ...given.map(({ name }) => name),
          option ?? "",
        ]),
    ),
    grants: given,
    lasting: lasting === null ? null : { option },
  };
};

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
