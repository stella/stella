import { Result } from "better-result";
import { realpathSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { isPathInside } from "@stll/portable-path";

import {
  CODEX_APPROVALS_REVIEWER,
  type CodexReportedPermissions,
  type CodexThreadSettings,
} from "./protocol";

/**
 * Whether Codex runs a thread at the permissions stella asked for. What a
 * request names is only a wish: Codex answers `thread/start`, `thread/resume`
 * and `thread/fork` with the settings in effect, and sends
 * `thread/settings/updated` when they change. A turn runs only while what
 * Codex last said is as strict as what was asked, or stricter.
 */

/** What a thread was asked to run at, as Codex's report is compared with it. */
export type CodexPermissionsAsked = {
  approvalPolicy: CodexThreadSettings["approvalPolicy"];
  /** `null` with a permission profile, which says what files are open. */
  sandbox: "workspace-write" | "read-only" | null;
  permissions: string | null;
  networkAccess: boolean;
  /** The folders a run may write to, its own among them. */
  writableFolders: readonly string[];
  /** Whether it may also write to the computer's shared temporary folders. */
  temporaryFolders: boolean;
};

/**
 * The policies that ask at least as often as the one asked for. `never` asks
 * about nothing, so it only ever stands for itself.
 */
const AS_STRICT = {
  untrusted: ["untrusted"],
  "on-request": ["untrusted", "on-request"],
  never: ["never"],
} as const satisfies Record<
  CodexPermissionsAsked["approvalPolicy"],
  readonly string[]
>;

/** The sandboxes that open no more than the one asked for. */
const AS_CLOSED = {
  "workspace-write": ["readOnly", "workspaceWrite"],
  "read-only": ["readOnly"],
} as const satisfies Record<"workspace-write" | "read-only", readonly string[]>;

const SandboxSchema = v.object({
  type: v.string(),
  networkAccess: v.boolean(),
});

const WritesSchema = v.object({
  /** Beside the folder the thread works in, which Codex does not list. */
  writableRoots: v.array(v.string()),
  excludeSlashTmp: v.boolean(),
  excludeTmpdirEnvVar: v.boolean(),
});

/**
 * A folder's name as the computer reads it, or null for one that depends on
 * where it is read, or on where a link before a `..` leads. Windows takes
 * either slash, ignores case, and has a long form of every path.
 */
const folderName = (folder: string): string | null => {
  if (folder.split(/[/\\]/u).includes("..")) {
    return null;
  }
  if (process.platform !== "win32") {
    return path.isAbsolute(folder) ? path.resolve(folder) : null;
  }
  const short = folder
    .replaceAll("/", "\\")
    .replace(/^\\\\\?\\UNC\\/iu, "\\\\")
    .replace(/^\\\\\?\\/u, "");
  // Without its drive a path is another one on each drive.
  return /^(?:[a-z]:\\|\\\\)/iu.test(short)
    ? path.resolve(short).toLowerCase()
    : null;
};

/** Null for one not there or not readable: only its name can be compared. */
const realFolderName = (folder: string): string | null =>
  Result.try(() => folderName(realpathSync.native(folder))).unwrapOr(null);

/** Whether `folder` is the one asked for or lies in it, links resolved. */
const isWithin = (asked: string, folder: string): boolean => {
  const name = folderName(folder);
  if (name === null) {
    return false;
  }
  if (name === folderName(asked)) {
    return true;
  }
  const [realAsked, real] = [realFolderName(asked), realFolderName(folder)];
  return realAsked !== null && real !== null && isPathInside(realAsked, real);
};

/** Whether every folder Codex lets the thread write to was asked for. */
export const keepsFolders = (
  { cwd, sandbox }: Pick<CodexReportedPermissions, "cwd" | "sandbox">,
  { temporaryFolders, writableFolders }: CodexPermissionsAsked,
): boolean => {
  const writes = v.safeParse(WritesSchema, sandbox);
  if (!writes.success || typeof cwd !== "string") {
    return false;
  }
  const { excludeSlashTmp, excludeTmpdirEnvVar, writableRoots } = writes.output;
  return (
    (temporaryFolders || (excludeSlashTmp && excludeTmpdirEnvVar)) &&
    [cwd, ...writableRoots].every((folder) =>
      writableFolders.some((asked) => isWithin(asked, folder)),
    )
  );
};

/**
 * On Windows a wider list does not refuse a run until
 * `permissions-in-effect.real.test.ts`, which reads how Codex spells folders,
 * has passed there.
 */
const REFUSES_OTHER_FOLDERS = process.platform !== "win32";

/** Anything missing, or that stella does not know, does not count as kept. */
export const keepsPermissions = (
  reported: CodexReportedPermissions,
  asked: CodexPermissionsAsked,
): boolean => {
  const sandbox = v.safeParse(SandboxSchema, reported.sandbox);
  if (!sandbox.success) {
    return false;
  }
  const { type, networkAccess } = sandbox.output;
  return (
    AS_STRICT[asked.approvalPolicy].some(
      (policy) => policy === reported.approvalPolicy,
    ) &&
    reported.approvalsReviewer === CODEX_APPROVALS_REVIEWER &&
    AS_CLOSED[asked.sandbox ?? "workspace-write"].some(
      (sandboxType) => sandboxType === type,
    ) &&
    (asked.networkAccess || !networkAccess) &&
    (type === "readOnly" ||
      !REFUSES_OTHER_FOLDERS ||
      keepsFolders(reported, asked)) &&
    keepsProfile(reported.activePermissionProfile, asked.permissions)
  );
};

/** The profile is stella's own: its name is new for every thread. */
export const keepsProfile = (
  active: CodexReportedPermissions["activePermissionProfile"],
  permissions: string | null,
): boolean =>
  permissions === null ||
  (active?.id === permissions &&
    (active.extends === null || active.extends === undefined));
