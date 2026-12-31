import * as v from "valibot";

import type { AgentInputRefusalReason } from "@stll/agent-input";

import type { ACTION_ADMISSION_CODES } from "./action-admission";
import { API_VALIDATION_CONSTRAINTS, API_VALIDATION_ERROR_CODE } from "./error";
import type { BlockedInvoiceDocument } from "./invoice-report";
import type { ProviderDiagnostic } from "./provider-setup";
import type { ApiRefusalCode } from "./refusal-codes";

export const safeHandlerErrorResponseSchemas = <TErrorSchema>(
  errorSchema: TErrorSchema,
) =>
  ({
    400: errorSchema,
    401: errorSchema,
    402: errorSchema,
    403: errorSchema,
    404: errorSchema,
    409: errorSchema,
    413: errorSchema,
    422: errorSchema,
    426: errorSchema,
    428: errorSchema,
    429: errorSchema,
    500: errorSchema,
    502: errorSchema,
    503: errorSchema,
  }) as const;

export type HandlerErrorStatusCode = keyof ReturnType<
  typeof safeHandlerErrorResponseSchemas
>;
export type HandlerRefusals = Record<HandlerErrorStatusCode, SafeErrorBody>;

/** Request parsing can refuse a field before a handler runs. */
export type InvalidRequestBody = v.InferOutput<typeof invalidRequestBodySchema>;

export type GatewayErrorCode =
  | "PUBLIC_READ_TIMEOUT"
  | (typeof ACTION_ADMISSION_CODES)[
      | "configurationIncomplete"
      | "leaseLost"
      | "organizationStateUnreadable"
      | "storeUnavailable"]
  | "configuration_unavailable"
  | "mcp_oauth_refresh_refused"
  | "service_busy"
  | "upstream_unavailable";

export type HandlerErrorCode = ApiRefusalCode | GatewayErrorCode;

/**
 * Structured 428 detail for a queued run whose estimated consumption
 * crosses the confirmation threshold: the client re-submits the same
 * request with `confirmedUnits >= estimatedUnits` to proceed. Distinct
 * from `usage` (the 402 over-limit detail) — this is not an over-limit
 * state, and the run may well be affordable. Answered as a 428, never a
 * 409: run initiators already use 409 for "a run is active on this
 * document", and clients resolve that by attaching the existing run.
 */
export type HandlerErrorConfirmationDetail = {
  estimatedUnits: number;
  availableUnits: number;
};

/**
 * Ceremony fields of an agent-auth ID-JAG `interaction_required` step-up: a
 * human must complete the RFC 8628-style claim ceremony before a first
 * `(iss, sub)` delegation is written. The pinned guide reserves `claim` for
 * these ceremony fields only; the registration handles ride at the top level
 * via {@link HandlerErrorStepUp}, mirroring the `service_auth` registration
 * envelope so an agent parses both responses with one shape.
 */
export type HandlerErrorClaim = {
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
};

/**
 * Top-level step-up handles paired with {@link HandlerErrorClaim} on an
 * agent-auth ID-JAG `interaction_required`: the registration id, its identity
 * type, the claim ceremony endpoint, the claim token plus its absolute
 * expiry, and the scopes granted once the ceremony completes.
 */
export type HandlerErrorStepUp = {
  registration_id: string;
  registration_type: string;
  claim_url: string;
  claim_token: string;
  claim_token_expires: string;
  post_claim_scopes: string[];
};

/** One field a template fill requires. */
export type HandlerErrorMissingRequiredField = {
  path: string;
  label: string | null;
  inputType: string;
  options: string[] | null;
};

/**
 * A matter a refusal names (one the caller may see), by id and name, so a
 * client renders it in its own language instead of reading `message`.
 */
export type HandlerErrorMatter = {
  id: string;
  name: string;
};

/**
 * A file a request may choose from, by the id to pass back and its name, so a
 * client offers the choices without reading `message`.
 */
export type HandlerErrorAttachment = {
  attachmentId: string;
  fileName: string;
};

/**
 * Stored text of a document that no version holds, so a client can say whose
 * it is and what to do about it in its own language.
 */
export type HandlerErrorUnsavedText = {
  entityId: string;
  /** Names the document inside a folder the caller asked about. */
  documentName: string;
} & (
  | { kind: "own-draft" | "own-desktop-edit" | "shared-edit" }
  /** `editorName` is null when the editor is no longer a member. */
  | { kind: "colleague-draft"; editorName: string | null }
  /** `columnName` is the file column the other matter lacks. */
  | { kind: "recovery-draft"; columnName: string }
);

/** Whose text it is, as far as the person asking may know. */
export type TextAuthors = {
  /** The person asking has text among it. */
  own: boolean;
  /** Other people, a few of them by name. */
  names: string[];
  /** Further people: beyond those named, or whose name may not be read. */
  others: number;
};

/**
 * Saved text that no version holds and that a deletion would end. A client
 * asks the person and repeats the deletion with `confirmation`.
 */
export type EndingText = {
  /** Stands for exactly this text; other text needs a new answer. */
  confirmation: string;
  /** How many documents hold such text. */
  documents: number;
  /** Offered to its author as a saved draft for `keptDays` days. */
  kept: TextAuthors;
  keptDays: number;
  /** Deleted together with the document. */
  lost: TextAuthors;
};

/**
 * The task links a move would remove. A client asks the person and repeats the
 * move with this number.
 */
export type HandlerErrorTaskLinks = {
  count: number;
};

/** A column and how many of the moved or copied documents hold a value in it. */
export type DroppedColumn = {
  columnName: string;
  documents: number;
};

/** Files whose column the other matter does not have. */
export type DroppedFiles = {
  count: number;
  /** The first few of them. */
  files: { columnName: string; documentName: string; fileName: string }[];
};

/** What a copy lacks, as its answer says it; both empty when nothing does. */
export type TransferLeftOut = {
  droppedColumns: DroppedColumn[];
  droppedFiles: DroppedFiles;
};

/**
 * What a move has no place for in the other matter. Values go once the person
 * agrees: a client repeats the move with `confirmation`. Files never do.
 */
export type HandlerErrorDroppedColumns =
  | {
      type: "values";
      /** Stands for exactly these columns; others need a new answer. */
      confirmation: string;
      columns: DroppedColumn[];
    }
  | ({ type: "files" } & DroppedFiles);

/**
 * The options a change would take from a column while the conditions of other
 * columns use them, each with the names of those columns.
 */
export type HandlerErrorOptionsInUse = {
  option: string;
  columns: string[];
}[];

/**
 * What a credit note over its original's total could still credit: the
 * largest net amount of one of its lines, the others unchanged; 0 when none
 * fits. The line is the one the request changed, or the note's last.
 */
export const creditLimitSchema = v.object({
  line: v.picklist(["changed", "last"]),
  netAmountMinor: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  currency: v.string(),
});
export type HandlerErrorCreditLimit = v.InferOutput<typeof creditLimitSchema>;

/** A rejected input and its field path. */
export type HandlerErrorValidationIssue = {
  path: string;
  code?: string | undefined;
  message: string;
  /** Why it was refused; absent reads as a value the domain does not admit. */
  reason?: AgentInputRefusalReason | undefined;
};

export type SafeErrorBody = {
  providerDiagnostic?: ProviderDiagnostic;
  code?: HandlerErrorCode;
  message: string;
  /** Corrective next step for programmatic clients. */
  hint?: string;
  clause?:
    | { slotKey: string; id?: string | undefined; name?: string | undefined }
    | undefined;
  /** The name of the document type a refused playbook is for, and the one its
   *  columns in the matter wait for when that is another. */
  playbookType?: { current: string; columns?: string | undefined } | undefined;
  /** Today's name of the document type a refused name belongs to. */
  documentTypeName?: string | undefined;
  contactUrl?: string;
  retryable?: boolean;
  /** Advised wait before retrying, in milliseconds. */
  retryAfterMs?: number;
  /** Field-scoped reasons the request was rejected. */
  issues?: HandlerErrorValidationIssue[];
  /** Matter destination for a scope correction the caller may follow. */
  workspaceId?: string;
  /**
   * Structured fields surfaced on specific error responses. Today
   * only the 402 UsageLimitExceeded path uses them so the
   * frontend can render an "x of y units left" modal without
   * parsing the human-readable message. Optional everywhere so
   * other handlers don't have to populate them.
   */
  reason?: string;
  required?: number;
  available?: number;
  /**
   * Structured 428 detail when a queued run's estimated consumption
   * needs an explicit go-ahead (see HandlerErrorConfirmationDetail).
   */
  confirmation?: HandlerErrorConfirmationDetail;
  /**
   * OAuth-style machine-readable error identifier surfaced on the
   * agent-auth ID-JAG path (e.g. `login_required`,
   * `interaction_required`, `issuer_not_enabled`). Optional everywhere.
   */
  error?: string;
  /**
   * Step-up ceremony fields on an ID-JAG `interaction_required`. Per the
   * pinned guide `claim` carries ceremony fields only; the registration
   * handles below ride at the top level (spread from the error's `stepUp`),
   * mirroring the `service_auth` registration envelope. Optional everywhere.
   */
  claim?: HandlerErrorClaim;
  registration_id?: string;
  registration_type?: string;
  claim_url?: string;
  claim_token?: string;
  claim_token_expires?: string;
  post_claim_scopes?: string[];
  /** Every required field a rejected fill was missing, in full (see
   *  HandlerErrorMissingRequiredField). Optional everywhere. */
  requiredFields?: HandlerErrorMissingRequiredField[];
  /** The matters a refusal is about, by id and name (see HandlerErrorMatter).
   *  Optional everywhere. */
  matters?: HandlerErrorMatter[];
  /** The files a request must choose between (see HandlerErrorAttachment).
   *  Optional everywhere. */
  attachments?: HandlerErrorAttachment[];
  /** The text a request would have removed (see HandlerErrorUnsavedText).
   *  Optional everywhere. */
  unsavedText?: HandlerErrorUnsavedText;
  /** The task links a move would remove (see HandlerErrorTaskLinks).
   *  Optional everywhere. */
  taskLinks?: HandlerErrorTaskLinks;
  /** What a move has no place for (see HandlerErrorDroppedColumns).
   *  Optional everywhere. */
  droppedColumns?: HandlerErrorDroppedColumns;
  /** The column options a change would take from conditions that use them (see
   *  HandlerErrorOptionsInUse). Optional everywhere. */
  optionsInUse?: HandlerErrorOptionsInUse;
  /** The saved text a deletion would end (see EndingText).
   *  Optional everywhere. */
  endingText?: EndingText;
  /** Why AI providers turned down the settings a save tried, one entry per
   *  provider, without the credentials it was given. Optional everywhere. */
  providerRefusals?: ProviderDiagnostic[];
  /** What a credit note could still credit (see HandlerErrorCreditLimit).
   *  Optional everywhere. */
  creditLimit?: HandlerErrorCreditLimit;
  /** Only when the caller can open the invoice that already holds this work. */
  existingInvoice?: { workspaceId: string; invoiceId: string };
  /** Authorized billing view only. Keep both fields out of diagnostics. */
  blockedInvoiceDocuments?: BlockedInvoiceDocument[];
  blockedInvoiceNumbers?: string[];
};

export const safeHandlerErrorResponseSchema = v.looseObject({
  message: v.string(),
  code: v.optional(v.string()),
});

export const invalidRequestBodySchema = v.object({
  ...safeHandlerErrorResponseSchema.entries,
  code: v.literal(API_VALIDATION_ERROR_CODE),
  issues: v.pipe(
    v.array(
      v.object({
        field: v.string(),
        constraint: v.picklist(API_VALIDATION_CONSTRAINTS),
        limit: v.optional(v.number()),
      }),
    ),
    v.minLength(1),
  ),
});
export const validRefusal = (value: unknown) =>
  v.is(safeHandlerErrorResponseSchema, value) &&
  (value.code !== API_VALIDATION_ERROR_CODE ||
    v.is(invalidRequestBodySchema, value));
