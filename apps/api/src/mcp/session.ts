import type { PermissionInput } from "@stll/permissions";

import type { AgentRunPlace } from "@/api/mcp/constants";

export type McpSession = {
  userId: string;
  organizationId: string;
  scopes: string[];
  credential?:
    | { type: "agent_run"; runId: string; place: AgentRunPlace }
    | {
        type: "oauth_client";
        clientId: string;
        grantId?: string;
        /**
         * The session that granted the token (`sid`). Absent when the token
         * names none, which no organization's single sign-on covers.
         */
        grantSessionId?: string;
        /**
         * The trusted issuer a Claude auto-connect token came through
         * (`AUTO_CONNECT_ISSUER_CLAIM`). Absent on every other token.
         */
        autoConnectIssuerId?: string;
        issuedAt: number;
      }
    /**
     * `permissions` is the key's own permission set, already checked to be a
     * subset of its owner's current role when the credential resolved. It rides
     * on the credential because it is the credential's attenuation, and the
     * authorization path ANDs it with the role
     * (`mcp/effective-authority.ts`). A key with no usable set never resolves,
     * so the field is required on this branch.
     */
    | {
        type: "machine_api_key" | "personal_api_key";
        id: string;
        name: string;
        permissions: PermissionInput;
      }
    | { type: "delegated_user" };
  /** Optional server-issued attenuation; absent means the full live access set. */
  workspaceIds?: string[];
  /**
   * The membership row an OAuth access token was issued under; the session
   * opens only while that row is the user's current membership. Absent on
   * credentials that carry no such claim.
   */
  memberId?: string;
};

/** Which kind of credential opened a session, for telemetry and reporting. */
export type McpCredentialType = NonNullable<McpSession["credential"]>["type"];

export const admittedOAuthCredential = Symbol("admittedOAuthCredential");

export type OAuthCredential = Extract<
  NonNullable<McpSession["credential"]>,
  { type: "oauth_client" }
>;

export type AdmittedOAuthCredential = OAuthCredential & {
  readonly [admittedOAuthCredential]: true;
  readonly registrationId: string | null;
};

export const admittedRunCredential = Symbol("admittedRunCredential");

export type RunCredential = Extract<
  NonNullable<McpSession["credential"]>,
  { type: "agent_run" }
>;

/** A run's credential whose run was read, or that the server opened itself. */
export type AdmittedRunCredential = RunCredential & {
  readonly [admittedRunCredential]: true;
};

export type AdmittedMcpSession = Omit<McpSession, "credential"> & {
  credential?:
    | Exclude<
        NonNullable<McpSession["credential"]>,
        OAuthCredential | RunCredential
      >
    | AdmittedOAuthCredential
    | AdmittedRunCredential;
};
