import { panic } from "better-result";

import type { AgentInputRefusalReason } from "@stll/agent-input";
import {
  AGENT_INPUT_REFUSAL_REASON,
  isAgentInputRefusalReason,
} from "@stll/agent-input";
import { ACTION_ADMISSION_CODES } from "@stll/api-contract/action-admission";
import {
  LEGAL_HOLD_ACTIVE,
  LEGAL_HOLD_ACTIVE_HINT,
} from "@stll/api-contract/legal-holds";
import { MODEL_RUN_CAP_CODES } from "@stll/api-contract/model-run-caps";

import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { VALIDATION_ERROR_STATUSES } from "@/api/mcp/validation-statuses";

/**
 * Machine-readable error codes for the MCP tool-error envelope. The MCP server
 * is used almost exclusively by AI agents (and the companion CLI), so every
 * tool error carries one of these stable codes alongside a human message and an
 * actionable `hint`. Agents branch on the code; the CLI maps it to an exit code
 * (e.g. `feature_disabled` -> exit 5, see `packages/cli`). The set is closed: a
 * new failure mode must pick an existing code or add one here deliberately.
 */
export const MCP_ERROR_CODES = [
  ...Object.values(ACTION_ADMISSION_CODES),
  ...Object.values(MODEL_RUN_CAP_CODES),
  /** Input failed validation at the tool boundary (shape, type, range). */
  "validation_error",
  /** The read result needs a smaller selection or page. */
  "result_too_large",
  /** The session lacks the OAuth scope the tool requires. */
  "missing_scope",
  /** The tool's backing feature is turned off for this deployment/org. */
  "feature_disabled",
  /** The named resource does not exist or the caller cannot access it. */
  "not_found",
  /** A destructive operation needs `confirm: true` after human approval. */
  "confirmation_required",
  /**
   * The caller is authenticated and holds the required scope, but the member
   * role lacks permission for the operation (or workspace access was denied).
   * Maps a backing handler's 401/403 through the generic capability path; the
   * CLI keys exit code 8 off it.
   */
  "permission_denied",
  /**
   * The operation would exceed the organization's usage entitlement (a backing
   * handler's 402). Distinct from `rate_limited` (a transient window) and
   * `permission_denied` (an authorization gap): retrying without freeing usage
   * will not succeed. The CLI keys exit code 9 off it.
   */
  "usage_limited",
  /**
   * The request is valid but conflicts with current state (a backing handler's
   * 409): duplicate link, name already taken, concurrent edit. Distinct from
   * `validation_error` (the input itself is well-formed) and `not_found`; the
   * handler's message names the conflicting resource. The CLI keys exit code
   * 10 off it.
   */
  "conflict",
  /** A copy whose commit was not confirmed: it may exist, so look before a repeat. */
  "copy_outcome_unknown",
  /** Active legal holds retain evidence until an authorized human releases them. */
  LEGAL_HOLD_ACTIVE,
  /** The caller exceeded a rate limit; retry after the window. */
  "rate_limited",
  /** A named external dependency is temporarily unavailable; retry is safe. */
  "upstream_unavailable",
  /**
   * The public corpus read (a database statement or a search index request)
   * exceeded its statement budget or the tool call's latency budget; narrow
   * and retry.
   */
  "public_read_timeout",
  /**
   * The case-law and legislation search index could not be reached (refused
   * or reset connection, failed DNS lookup, timeout, or a 502/503/504 from
   * the gateway in front of it). Nothing in the call caused it; resending the
   * same call once the index is back succeeds.
   */
  "search_index_unavailable",
  /** No tool with the given name is exposed on this surface. */
  "unknown_tool",
  /**
   * A capability call was built from a capability catalog the caller no
   * longer has; the client reads the current catalog and the caller repeats.
   */
  "capability_catalog_stale",
  /** The local client is older than this server supports; the hint names the update. */
  "client_too_old",
  /** An unexpected server-side failure; details are not leaked to the caller. */
  "internal_error",
] as const;

export type McpErrorCode = (typeof MCP_ERROR_CODES)[number];

export const isMcpErrorCode = (code: unknown): code is McpErrorCode =>
  MCP_ERROR_CODES.some((candidate) => candidate === code);

/**
 * Map a backing safe handler's HTTP-ish status onto a stable envelope code,
 * preserving the handler's curated message at the call site. Mirrors the sweep
 * of 4xx statuses the handlers actually return:
 *  - 400 / 413 / 422 -> `validation_error` (shape, payload size, semantic);
 *  - 401 / 403 -> `permission_denied` (the tool paths are always authenticated,
 *    so a 401 here is an authorization gap, not a login prompt);
 *  - 402 -> `usage_limited`; 404 -> `not_found`; 409 -> `conflict`;
 *  - 429 -> `rate_limited`.
 * Any other status (5xx, or an unmapped value) is a genuine server failure whose
 * detail must not leak, so it falls through to `internal_error`.
 */
export const statusCodeToErrorCode = (status: number): McpErrorCode => {
  if (VALIDATION_ERROR_STATUSES.some((validation) => validation === status)) {
    return "validation_error";
  }
  switch (status) {
    case 401:
    case 403:
      return "permission_denied";
    case 402:
      return "usage_limited";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 429:
      return "rate_limited";
    default:
      return "internal_error";
  }
};

/**
 * Handler domain codes whose status alone would misclassify them. A register
 * nobody configured answers 428, which elsewhere means a precondition the
 * caller can meet by retrying; here the caller's organization or deployment
 * lacks a credential, so the tool is unavailable until someone adds it.
 */
const DOMAIN_CODE_CLASSIFICATION: ReadonlyMap<string, McpErrorCode> = new Map([
  ["registry_configuration_required", "feature_disabled"],
]);

/** The envelope code for a handler refusal: its own code first, then status. */
export const classifyHandlerRefusal = (
  status: number,
  code: string | undefined,
): McpErrorCode => {
  if (code === undefined) {
    return statusCodeToErrorCode(status);
  }
  if (isMcpErrorCode(code)) {
    return code;
  }
  return DOMAIN_CODE_CLASSIFICATION.get(code) ?? statusCodeToErrorCode(status);
};

/**
 * One structured validation issue in the error envelope. `path` is the dot-path
 * to the offending field (empty string for a whole-object / root issue);
 * `message` explains the refusal; `reason` is the closed word an operator
 * counts it by, shared with the agent-input readers so every tool names the
 * same refusal the same way; `code` identifies a handler domain failure
 * without extending the transport envelope's closed classification set.
 */
export type McpValidationIssue = {
  path: string;
  message: string;
  reason: AgentInputRefusalReason;
  code?: string | undefined;
};

/**
 * The issues of a `validation_error`: at least one. The refusal is the
 * caller's to fix, and the issue names what to fix and the reason an operator
 * counts it by, so an envelope without one leaves both blind.
 */
export type McpValidationIssues = readonly [
  McpValidationIssue,
  ...McpValidationIssue[],
];

/** Whether a collected list holds an issue, so it can carry a refusal. */
export const hasIssues = (
  issues: readonly McpValidationIssue[],
): issues is McpValidationIssues => issues.length > 0;

/**
 * The issues of a refusal its producer only makes with one: a reader's
 * failed reading, a merge that refused every entry. Empty there is a bug.
 */
export const refusalIssues = (
  issues: readonly McpValidationIssue[],
): McpValidationIssues =>
  hasIssues(issues) ? issues : panic("A validation refusal named no issue");

/** A file the caller must choose between, by the id to pass back and its name. */
export type McpErrorAttachment = {
  attachmentId: string;
  fileName: string;
};

type McpRefusalOptions = {
  status: number;
  code?: string | undefined;
  message: string;
  issues?: unknown;
  attachments?: unknown;
  hint?: string | undefined;
  retryable?: boolean | undefined;
  retryAfterMs?: number | undefined;
};

/** A refusal ready for the structured envelope; absent fields are omitted. */
export type McpRefusal = {
  message: string;
  attachments?: McpErrorAttachment[];
  hint?: string;
  retryable?: boolean;
  retryAfterMs?: number;
} & (
  | { code: "validation_error"; issues: McpValidationIssues }
  | {
      code: Exclude<McpErrorCode, "validation_error">;
      issues: McpValidationIssue[];
    }
);

const errorAttachmentsOf = (
  attachments: unknown,
): McpErrorAttachment[] | undefined => {
  if (!isUnknownArray(attachments)) {
    return undefined;
  }
  const typed = attachments.flatMap((attachment) =>
    isRecord(attachment) &&
    typeof attachment["attachmentId"] === "string" &&
    typeof attachment["fileName"] === "string"
      ? [
          {
            attachmentId: attachment["attachmentId"],
            fileName: attachment["fileName"],
          },
        ]
      : [],
  );
  return typed.length === 0 ? undefined : typed;
};

/** Transport classifications stay closed; handler domain codes identify issues. */
export const projectMcpRefusal = ({
  status,
  code,
  message,
  issues,
  attachments,
  hint,
  retryable,
  retryAfterMs,
}: McpRefusalOptions): McpRefusal => {
  const resolvedHint =
    hint ?? (code === LEGAL_HOLD_ACTIVE ? LEGAL_HOLD_ACTIVE_HINT : undefined);
  const resolvedRetryable = code === LEGAL_HOLD_ACTIVE ? false : retryable;
  const detailedIssues = isUnknownArray(issues)
    ? issues.flatMap((issue) => {
        if (
          !isRecord(issue) ||
          typeof issue["path"] !== "string" ||
          typeof issue["message"] !== "string"
        ) {
          return [];
        }
        // A handler's issue carries no reason of its own unless it was
        // built from one. Handlers run after the boundary read the value,
        // so a refusal there is the domain not admitting a readable value.
        const reason = issue["reason"];
        return [
          {
            path: issue["path"],
            message: issue["message"],
            reason: isAgentInputRefusalReason(reason)
              ? reason
              : AGENT_INPUT_REFUSAL_REASON.notAdmitted,
            ...(typeof issue["code"] === "string"
              ? { code: issue["code"] }
              : {}),
          },
        ];
      })
    : [];
  const choices = errorAttachmentsOf(attachments);
  const refused =
    code !== undefined && !isMcpErrorCode(code)
      ? [
          {
            path: "",
            code,
            message,
            reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
          },
          ...detailedIssues,
        ]
      : detailedIssues;
  const common = {
    message,
    ...(choices === undefined ? {} : { attachments: choices }),
    ...(resolvedHint === undefined ? {} : { hint: resolvedHint }),
    ...(resolvedRetryable === undefined
      ? {}
      : { retryable: resolvedRetryable }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
  const resolved = classifyHandlerRefusal(status, code);
  if (resolved !== "validation_error") {
    return { ...common, code: resolved, issues: refused };
  }
  // A handler refusal that names no field refuses the request as a whole:
  // the envelope says so at the root, in the handler's own words.
  const [
    first = {
      path: "",
      message,
      reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
    },
    ...rest
  ] = refused;
  return { ...common, code: resolved, issues: [first, ...rest] };
};
