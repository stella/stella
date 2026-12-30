import * as v from "valibot";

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
