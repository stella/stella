import { describe, expect, test } from "bun:test";

import {
  type CodexPermissionsAsked,
  keepsPermissions,
} from "./permissions-in-effect";

const ASK = {
  approvalPolicy: "untrusted",
  sandbox: "workspace-write",
  permissions: null,
  networkAccess: false,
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
} as const satisfies CodexPermissionsAsked;

const reported = (overrides: object = {}) => ({
  approvalPolicy: "untrusted",
  approvalsReviewer: "user",
  sandbox: { type: "workspaceWrite", networkAccess: false },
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
    [
      "the network on",
      ASK,
      { sandbox: { type: "workspaceWrite", networkAccess: true } },
    ],
    ["writes for a completion", COMPLETION, { approvalPolicy: "never" }],
    ["questions for a completion", COMPLETION, READ_ONLY],
  ] as const)("is not kept: %s", (_name, asked, overrides) => {
    expect(keepsPermissions(reported(overrides), asked)).toBe(false);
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
