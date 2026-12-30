import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type CodexPermissionsAsked,
  keepsFolders,
  keepsPermissions,
} from "./permissions-in-effect";

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "stella-folders-")));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
const [CHAT, CACHE, OTHER] = ["chat", "cache", "other"].map((name) => {
  const folder = path.join(root, name);
  mkdirSync(folder);
  return folder;
}) as [string, string, string];
const LINKED = path.join(root, "linked-cache");
symlinkSync(CACHE, LINKED, "junction");
const INNER = path.join(CHAT, "drafts");
mkdirSync(INNER);
/** In the chat by its name, elsewhere in truth. */
const LINK_OUT = path.join(CHAT, "elsewhere");
symlinkSync(OTHER, LINK_OUT, "junction");
const MISSING = path.join(root, "not-there");

const ASK = {
  approvalPolicy: "untrusted",
  sandbox: "workspace-write",
  permissions: null,
  networkAccess: false,
  writableFolders: [CHAT, CACHE],
  temporaryFolders: true,
} as const satisfies CodexPermissionsAsked;
const FULL_AUTO = {
  ...ASK,
  approvalPolicy: "on-request",
  networkAccess: true,
} as const satisfies CodexPermissionsAsked;
const COMPLETION = {
  ...ASK,
  approvalPolicy: "never",
  sandbox: "read-only",
  writableFolders: [],
  temporaryFolders: false,
} as const satisfies CodexPermissionsAsked;

const WRITES = {
  type: "workspaceWrite",
  networkAccess: false,
  writableRoots: [CACHE],
  excludeSlashTmp: false,
  excludeTmpdirEnvVar: false,
};

const reported = (overrides: object = {}) => ({
  approvalPolicy: "untrusted",
  approvalsReviewer: "user",
  cwd: CHAT,
  sandbox: WRITES,
  ...overrides,
});
const READ_ONLY = { sandbox: { type: "readOnly", networkAccess: false } };
const GRANULAR = {
  granular: { sandbox_approval: true, rules: true, mcp_elicitations: true },
};

describe("what Codex reports", () => {
  test.each([
    ["the same", ASK, {}],
    ["a closed sandbox", ASK, READ_ONLY],
    ["a stricter policy", FULL_AUTO, {}],
    [
      "no network where it may be on",
      FULL_AUTO,
      { approvalPolicy: "on-request" },
    ],
    [
      "a completion's own",
      COMPLETION,
      { approvalPolicy: "never", ...READ_ONLY },
    ],
  ] as const)("is kept: %s", (_name, asked, overrides) => {
    expect(keepsPermissions(reported(overrides), asked)).toBe(true);
  });

  test.each([
    ["a policy that asks less", ASK, { approvalPolicy: "on-request" }],
    ["a policy that never asks", ASK, { approvalPolicy: "never" }],
    ["never for full auto", FULL_AUTO, { approvalPolicy: "never" }],
    ["a granular policy", ASK, { approvalPolicy: GRANULAR }],
    ["a policy stella does not know", ASK, { approvalPolicy: "sometimes" }],
    ["no policy", ASK, { approvalPolicy: undefined }],
    ["another reviewer", ASK, { approvalsReviewer: "auto_review" }],
    ["no reviewer", ASK, { approvalsReviewer: undefined }],
    [
      "no sandbox",
      ASK,
      { sandbox: { type: "dangerFullAccess", networkAccess: false } },
    ],
    ["a sandbox left out", ASK, { sandbox: undefined }],
    ["the network on", ASK, { sandbox: { ...WRITES, networkAccess: true } }],
    ["writes for a completion", COMPLETION, { approvalPolicy: "never" }],
    ["questions for a completion", COMPLETION, READ_ONLY],
  ] as const)("is not kept: %s", (_name, asked, overrides) => {
    expect(keepsPermissions(reported(overrides), asked)).toBe(false);
  });

  const writing = (sandbox: object, cwd: unknown = CHAT) => ({
    cwd,
    sandbox: { ...WRITES, ...sandbox },
  });

  test.each([
    ["none", []],
    ["the run's own", [CHAT, CACHE]],
    ["with a slash at the end", [`${CACHE}${path.sep}`]],
    ["through a link", [LINKED]],
    ["a folder in one of them", [INNER]],
  ] as const)("folders asked for are kept: %s", (_name, writableRoots) => {
    expect(keepsFolders(writing({ writableRoots }), ASK)).toBe(true);
  });

  test("a folder that is not there yet is kept by its name", () => {
    const asked = { ...ASK, writableFolders: [CHAT, MISSING] };
    const at = (folder: string) =>
      keepsFolders(writing({ writableRoots: [folder] }), asked);
    expect(at(MISSING)).toBe(true);
    expect(at(`${MISSING}-either`)).toBe(false);
    // Where it leads cannot be read. Codex lists the folder asked for, never
    // one in it (`permissions-in-effect.real.test.ts`).
    expect(at(path.join(MISSING, "drafts"))).toBe(false);
  });

  test.each([
    ["another folder", [CACHE, OTHER]],
    ["only another folder", [OTHER]],
    ["the folder above", [root]],
    ["a link in the chat to another folder", [LINK_OUT]],
    ["the folder above a link's target", [`${LINK_OUT}${path.sep}..`]],
    ["the whole computer", [path.parse(root).root]],
    ["a folder named from nowhere", ["cache"]],
    ["no list", undefined],
    ["a list stella cannot read", [{ path: CACHE }]],
  ] as const)("other folders are not kept: %s", (_name, writableRoots) => {
    expect(keepsFolders(writing({ writableRoots }), ASK)).toBe(false);
  });

  test("the folder it works in is one of them", () => {
    for (const cwd of [CHAT, INNER]) {
      expect(keepsFolders(writing({}, cwd), ASK)).toBe(true);
    }
    for (const cwd of [OTHER, root, LINK_OUT, "chat", undefined, 7]) {
      expect(keepsFolders({ ...writing({}), cwd }, ASK)).toBe(false);
    }
  });

  test("shared temporary folders are kept only where they were asked for", () => {
    const closed = { ...ASK, temporaryFolders: false };
    const both = { excludeSlashTmp: true, excludeTmpdirEnvVar: true };
    expect(keepsFolders(writing(both), closed)).toBe(true);
    expect(keepsFolders(writing(both), ASK)).toBe(true);
    for (const opened of [
      { excludeSlashTmp: false },
      { excludeTmpdirEnvVar: false },
      { excludeSlashTmp: undefined },
      { excludeTmpdirEnvVar: undefined },
    ]) {
      expect(keepsFolders(writing({ ...both, ...opened }), closed)).toBe(false);
    }
  });

  test("a session that may write to another folder is refused, on Windows not yet", () => {
    for (const elsewhere of [
      writing({ writableRoots: [CACHE, OTHER] }),
      writing({}, OTHER),
    ]) {
      expect(keepsPermissions(reported(elsewhere), ASK)).toBe(
        process.platform === "win32",
      );
    }
  });

  test.skipIf(process.platform !== "win32")(
    "a folder of Windows without its drive is not kept",
    () => {
      for (const folder of [CACHE.slice(2), `\\\\?\\${CACHE.slice(2)}`]) {
        expect(keepsFolders(writing({ writableRoots: [folder] }), ASK)).toBe(
          false,
        );
      }
    },
  );

  test.skipIf(process.platform !== "win32").each([
    ["in capitals", CACHE.toUpperCase()],
    ["with forward slashes", CACHE.replaceAll("\\", "/")],
    ["in the long form", `\\\\?\\${CACHE}`],
  ])("a folder of Windows is kept: %s", (_name, folder) => {
    expect(keepsFolders(writing({ writableRoots: [folder] }), ASK)).toBe(true);
  });

  test("a profile counts only by its own name, extending no other", () => {
    const asked = { ...ASK, sandbox: null, permissions: "stella-1" };
    const at = (activePermissionProfile: object | undefined) =>
      keepsPermissions(
        reported(
          activePermissionProfile === undefined
            ? {}
            : { activePermissionProfile },
        ),
        asked,
      );
    expect(at({ id: "stella-1" })).toBe(true);
    expect(at({ id: "stella-1", extends: "wide" })).toBe(false);
    expect(at({ id: "wide" })).toBe(false);
    expect(at(undefined)).toBe(false);
  });
});
