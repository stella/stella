import { Result } from "better-result";
import { realpathSync } from "node:fs";
import path from "node:path";

import {
  type ChatLocalRunApprovalGrant,
  type ChatLocalRunKnownApprovalScope,
  fitsLocalRunApproval,
} from "@stll/api-contract/chat-local-run-approval-paths";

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

const existingRealPath = (file: string): string | null => {
  const real = Result.try(() => realpathSync.native(file));
  return Result.isOk(real) ? real.value : null;
};

/** A backslash separates folders on Windows only; elsewhere names hold it. */
const SEPARATORS = path.sep === "\\" ? /[\\/]+/u : /\/+/u;

/**
 * `file` with every link resolved: the real path of its nearest existing
 * ancestor, then the rest as written, so a file not made yet resolves too.
 */
export const followedPath = (file: string): string | null => {
  if (!path.isAbsolute(file)) {
    return null;
  }
  // Each part is taken in the order the file system walks it: a link is
  // followed before a `..` after it climbs out of where the link leads.
  const parts = file.split(SEPARATORS).filter((part) => part !== "");
  let current =
    existingRealPath(path.parse(file).root) ?? path.parse(file).root;
  let missing = false;
  for (const part of parts) {
    if (part === ".") {
      continue;
    }
    if (part === "..") {
      // Past a part that does not exist, where `..` leads is unknown.
      if (missing) {
        return null;
      }
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    const real: string | null = missing ? null : existingRealPath(next);
    missing = real === null;
    current = real ?? next;
  }
  return current;
};

/**
 * `paths` as the places they lead to, each once. A relative one is read
 * against `cwd`, the folder the call works in; with none known it stays
 * unplaced.
 */
export const touchedPaths = (
  paths: readonly string[],
  cwd: string | null,
): TouchedPath[] => {
  const touched = new Map<string, TouchedPath>();
  for (const given of paths) {
    if (given === "") {
      continue;
    }
    // Joined as written: resolving `..` by name first could skip a link.
    const absolute =
      path.isAbsolute(given) || cwd === null
        ? given
        : `${cwd}${path.sep}${given}`;
    const located = followedPath(absolute);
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
export const touchedPattern = (pattern: string, cwd: string): TouchedPath => {
  const absolute = path.isAbsolute(pattern)
    ? pattern
    : `${cwd}${path.sep}${pattern}`;
  const parts = absolute.split(SEPARATORS);
  const wild = parts.findIndex((part) => /[*?[{]/u.test(part));
  const fixed = wild === -1 ? parts.length : wild;
  const folder = followedPath(parts.slice(0, fixed).join(path.sep) || path.sep);
  const rest = parts.slice(fixed);
  return folder === null || rest.includes("..")
    ? { type: "unplaced", path: pattern }
    : { type: "pattern", path: path.join(folder, rest.join(path.sep)) };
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
 * Characters that would hide or reorder part of a name: controls, line breaks
 * and format marks, but for the joiners some scripts are written with. Each
 * is spelled out, and a backslash that would read as such a spelling is
 * doubled, so no two paths come out the same.
 */
const UNSEEN = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const AMBIGUOUS_BACKSLASHES =
  /\\+(?=u\{|(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}])/gu;

const spelledOut = (name: string) =>
  name
    .replaceAll(AMBIGUOUS_BACKSLASHES, (run) => `${run}${run}`)
    .replaceAll(
      UNSEEN,
      (found) => `\\u{${(found.codePointAt(0) ?? 0).toString(16)}}`,
    );

/** A command's own lines and tabs are drawn as they are, the rest spelled. */
const commandText = (command: string) =>
  command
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
): string[] => {
  const workspace = followedPath(workspaceDir) ?? workspaceDir;
  return touched.map((entry) => {
    if (entry.type === "unplaced") {
      // An absolute one already reads as outside the run's folder.
      return spelledOut(
        path.isAbsolute(entry.path)
          ? entry.path
          : `${UNPLACED_PREFIX}${entry.path}`,
      );
    }
    const name = runRelativePath(entry.path, workspace);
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
  grants: readonly ApprovalGrant[];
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
  return typeof command === "string" ? commandText(command) : null;
};

/** All an approval of `asked` lets happen, as the person asked reads it. */
export const approvalScope = (
  { toolCall, paths, grants }: AskedAction,
  workspaceDir: string,
): ChatLocalRunKnownApprovalScope => ({
  type: "known",
  paths: approvalPathNames(paths, workspaceDir),
  command: askedCommand(toolCall),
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
