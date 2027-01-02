export const CLAUSE_LIMIT_ERROR_CODE = "clause_limit_reached";
export const CATEGORY_LIMIT_REACHED_CODE = "category_limit_reached";
export const CATEGORY_NOT_FOUND_ERROR_CODE = "category_not_found";
export const CLAUSE_DIRECTIVES_INVALID_CODE =
  "clause_directives_invalid" as const;
export const CLAUSE_VERSION_LIMIT_ERROR_CODE = "clause_version_limit_reached";

export const API_VALIDATION_ERROR_CODE = "validation" as const;

/**
 * Why a request field failed its schema. The 422 a rejected request gets
 * names each failing field this way, never with the rejected value, so a
 * client can say which field to fix and by how much.
 */
export const API_VALIDATION_CONSTRAINTS = [
  "required",
  "maxLength",
  "minLength",
  "maxBytes",
  "invalid",
] as const;

export type ApiValidationConstraint =
  (typeof API_VALIDATION_CONSTRAINTS)[number];

export type ApiValidationIssue = {
  /** Dotted path inside the request part, e.g. `name` or `items.0.title`. */
  field: string;
  constraint: ApiValidationConstraint;
  /** The bound a length or byte-size constraint was checked against. */
  limit?: number | undefined;
};

const isValidationConstraint = (
  value: unknown,
): value is ApiValidationConstraint =>
  API_VALIDATION_CONSTRAINTS.some((constraint) => constraint === value);

/** The issues a 422 carries in its error details; empty when it has none. */
export const parseApiValidationIssues = (
  details: Record<string, unknown> | undefined,
): ApiValidationIssue[] => {
  const issues = details?.["issues"];
  if (!Array.isArray(issues)) {
    return [];
  }
  return issues.flatMap((issue: unknown) => {
    if (
      typeof issue !== "object" ||
      issue === null ||
      !("field" in issue) ||
      typeof issue.field !== "string" ||
      !("constraint" in issue) ||
      !isValidationConstraint(issue.constraint)
    ) {
      return [];
    }
    return [
      {
        field: issue.field,
        constraint: issue.constraint,
        ...("limit" in issue && typeof issue.limit === "number"
          ? { limit: issue.limit }
          : {}),
      },
    ];
  });
};

/** A member removal met concurrent work on the same rows; retry shortly. */
export const MEMBER_REMOVAL_BUSY_CODE = "member_removal_busy" as const;

/** A matter's deletion met a chat of it that is being written; retry shortly. */
export const MATTER_DELETION_BUSY_CODE = "matter_deletion_busy" as const;

/** Why a member cannot leave the organization yet. */
export const ORGANIZATION_LEAVE_REFUSAL_CODE = {
  /** The auth server's own code for the same refusal of a removal. */
  onlyOwner: "YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER",
  /** The session's organization is not the one the member confirmed. */
  organizationChanged: "organization_leave_organization_changed",
  /** The member's running timer belongs to a month an administrator locked. */
  timerInLockedMonth: "time_period_locked",
} as const;

export type OrganizationLeaveRefusalCode =
  (typeof ORGANIZATION_LEAVE_REFUSAL_CODE)[keyof typeof ORGANIZATION_LEAVE_REFUSAL_CODE];

/** The submitted chat continuation does not match the server-owned pending turn. */
export const CHAT_CONTINUATION_REJECTED_ERROR_CODE =
  "chat_continuation_rejected" as const;

/** A chat user message with nothing a model can read: no text and no attachment. */
export const CHAT_MESSAGE_EMPTY_ERROR_CODE = "chat_message_empty" as const;

/**
 * Why a chat turn was refused before its stream began, for a reason the person
 * can act on: change the model, the permission level, the open file or the
 * attachment.
 */
export const CHAT_INPUT_REFUSAL_CODE = {
  activeFileNoText: "chat_active_file_no_text",
  activeFileTooLarge: "chat_active_file_too_large",
  agentRunAtPlan: "chat_agent_run_at_plan",
  agentRunsDisabled: "chat_agent_runs_disabled",
  attachmentNoText: "chat_attachment_no_text",
  attachmentUnsupported: "chat_attachment_unsupported",
  documentUnsupported: "chat_document_unsupported",
  imageInvalid: "bedrock_image_invalid",
  imageUnsupported: "image_input_unsupported",
  pdfHiddenText: "chat_pdf_hidden_text",
  pdfNotChecked: "chat_pdf_not_checked",
  toolsUnsupported: "chat_tools_unsupported",
} as const;

export type ChatInputRefusalCode =
  (typeof CHAT_INPUT_REFUSAL_CODE)[keyof typeof CHAT_INPUT_REFUSAL_CODE];

/** A chat request whose turn has no execution it may continue: the turn was
 *  stopped, superseded or already settled. */
export const CHAT_TURN_NOT_OWNED_ERROR_CODE = "chat_turn_not_owned" as const;

/** Another turn changed the chat thread while a message was being sent; send
 *  it again. */
export const CHAT_HISTORY_CHANGED_ERROR_CODE = "chat_history_changed" as const;

/** No chat thread of the caller under that id in the requested scope: another
 *  person's, deleted, or a matter thread asked for without its matter. */
export const CHAT_THREAD_NOT_FOUND_ERROR_CODE =
  "chat_thread_not_found" as const;

/**
 * Why the server refused to edit a user message and drop the turns after it.
 * After any of them the page reloads the thread as stored. Only `turnRunning`
 * and `historyChanged` pass: the same message can be edited again once
 * nothing runs. `targetMissing` and `targetNotUserMessage` do not change by
 * waiting.
 * - `targetMissing`: no such message of the requester in this thread and
 *   organization (another user's, another thread's, or one already dropped).
 * - `targetNotUserMessage`: the message is not a user message.
 * - `turnRunning`: a turn of the thread still runs.
 * - `historyChanged`: another turn changed the thread while the edit was
 *   being saved.
 */
export const CHAT_MESSAGE_EDIT_ERROR_CODE = {
  historyChanged: "chat_edit_history_changed",
  targetMissing: "chat_edit_target_missing",
  targetNotUserMessage: "chat_edit_target_not_user_message",
  turnRunning: "chat_edit_turn_running",
} as const;

export type ChatMessageEditErrorCode =
  (typeof CHAT_MESSAGE_EDIT_ERROR_CODE)[keyof typeof CHAT_MESSAGE_EDIT_ERROR_CODE];

/**
 * Why the server refused to answer a question of the chat again. The stored
 * chat is unchanged after any of them. Only `turnRunning` and
 * `historyChanged` pass by waiting or reloading.
 * - `targetMissing`: no such question in this thread and organization
 *   (another user's, another thread's, one already dropped, or one a
 *   sub-agent asked).
 * - `notAnswered`: the question has no answer to replace.
 * - `answerInvalid`: the answer does not fit the questions as stored.
 * - `messageIdTaken`: the id for the answered message names a stored one.
 * - `turnRunning`: a turn of the thread still runs.
 * - `historyChanged`: another turn changed the thread while the answer was
 *   being saved.
 */
export const CHAT_ANSWER_AGAIN_ERROR_CODE = {
  answerInvalid: "chat_answer_again_answer_invalid",
  historyChanged: "chat_answer_again_history_changed",
  messageIdTaken: "chat_answer_again_message_id_taken",
  notAnswered: "chat_answer_again_not_answered",
  targetMissing: "chat_answer_again_target_missing",
  turnRunning: "chat_answer_again_turn_running",
} as const;

export type ChatAnswerAgainErrorCode =
  (typeof CHAT_ANSWER_AGAIN_ERROR_CODE)[keyof typeof CHAT_ANSWER_AGAIN_ERROR_CODE];

/**
 * A request needed an encrypted (password-protected) file's content: an
 * encrypted PDF or Office document cannot be read, extracted or sent to a
 * model. Shared so every client can explain it instead of a generic failure.
 */
export const ENCRYPTED_CONTENT_ERROR_CODE = "encrypted_content" as const;

/**
 * A stored file has nothing to show: no viewer renders its type and no PDF
 * rendition exists. The file itself is fine and still downloads, so a client
 * offers the download instead of a retry.
 */
export const PREVIEW_UNAVAILABLE_ERROR_CODE = "preview_unavailable" as const;

export const API_FILE_SECURITY_REJECTED_ERROR_CODE =
  "file_security_rejected" as const;

export const DOCUMENT_PROCESSING_LIMIT_EXCEEDED_CODE =
  "document_processing_limit_exceeded" as const;

export const SERVICE_BUSY_CODE = "service_busy" as const;

export const FILE_SECURITY_REMEDIATION = {
  removeAttachedTemplate: "remove_attached_template",
} as const;

export type FileSecurityRemediation =
  (typeof FILE_SECURITY_REMEDIATION)[keyof typeof FILE_SECURITY_REMEDIATION];

export type ApiFileSecurityIssue = {
  code: string;
  message: string;
  path: "file";
  remediation?: FileSecurityRemediation | undefined;
};

export type ApiFileSecurityRejection = {
  code: typeof API_FILE_SECURITY_REJECTED_ERROR_CODE;
  hint: string;
  issues: ApiFileSecurityIssue[];
  message: string;
};

export type ApiFileSecurityRejectionDetails = Omit<
  ApiFileSecurityRejection,
  "message"
>;

/**
 * Machine-readable `code` on the 409 an optimistic-concurrency check returns
 * when the record moved under the caller. Shared so the handler that emits it
 * and the client that branches on it cannot drift apart.
 */
export const API_VERSION_CONFLICT_ERROR_CODE = "version_conflict" as const;
export const DOCUMENT_TOO_LARGE_ERROR_CODE = "document_too_large" as const;

/** A document already holds `DOCX_SUGGESTIONS_PENDING_MAX` pending suggestions. */
export const DOCX_SUGGESTIONS_PENDING_LIMIT_ERROR_CODE =
  "docx_suggestions_pending_limit" as const;

export type ApiValidationErrorValue = {
  expected?: string | undefined;
  found?: unknown;
  message?: string | undefined;
  on: string;
  property?: string | undefined;
  summary?: string | undefined;
  type: typeof API_VALIDATION_ERROR_CODE;
};

export type ApiErrorObjectValue = {
  code?: string | undefined;
  message: string;
  type?: never;
} & Record<string, unknown>;

export type ApiErrorValue =
  ApiErrorObjectValue | ApiValidationErrorValue | string | null | undefined;

export type ApiErrorInput = {
  status: number;
  value: ApiErrorValue;
};

export type NormalizedApiError = {
  code?: string;
  details?: Record<string, unknown>;
  rawMessage?: string;
  status: number;
};

export const parseApiErrorValue = (input: unknown): ApiErrorValue => {
  if (input === null || input === undefined || typeof input === "string") {
    return input;
  }
  if (typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  if (
    "type" in input &&
    input.type === API_VALIDATION_ERROR_CODE &&
    "on" in input &&
    typeof input.on === "string"
  ) {
    return {
      type: API_VALIDATION_ERROR_CODE,
      on: input.on,
      ...("expected" in input && typeof input.expected === "string"
        ? { expected: input.expected }
        : {}),
      ...("found" in input ? { found: input.found } : {}),
      ...("message" in input && typeof input.message === "string"
        ? { message: input.message }
        : {}),
      ...("property" in input && typeof input.property === "string"
        ? { property: input.property }
        : {}),
      ...("summary" in input && typeof input.summary === "string"
        ? { summary: input.summary }
        : {}),
    };
  }
  if (!("message" in input) || typeof input.message !== "string") {
    return null;
  }
  const result: ApiErrorObjectValue = {
    message: input.message,
    ...Object.fromEntries(
      Object.entries(input).filter(
        ([key]) => key !== "code" && key !== "message" && key !== "type",
      ),
    ),
  };
  if ("code" in input && typeof input.code === "string") {
    result.code = input.code;
  }
  return result;
};

// Refusal details belong to the authorized billing dialog, never diagnostics.
const NON_DETAIL_KEYS = new Set([
  "code",
  "message",
  "blockedInvoiceNumbers",
  "existingInvoice",
  "blockedInvoiceDocuments",
]);

const pickErrorDetails = (
  value: ApiErrorObjectValue,
): Record<string, unknown> | undefined => {
  const entries = Object.entries(value).filter(
    ([key]) => !NON_DETAIL_KEYS.has(key),
  );
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

/** Normalizes transport errors without applying client-specific presentation. */
export const normalizeApiError = ({
  status,
  value,
}: ApiErrorInput): NormalizedApiError => {
  if (value === null || value === undefined) {
    return { status };
  }
  if (typeof value === "string") {
    return { rawMessage: value, status };
  }
  if (value.type === API_VALIDATION_ERROR_CODE) {
    return {
      code: API_VALIDATION_ERROR_CODE,
      rawMessage: JSON.stringify(value),
      status,
    };
  }

  const details = pickErrorDetails(value);
  return {
    ...(value.code === undefined ? {} : { code: value.code }),
    ...(details === undefined ? {} : { details }),
    rawMessage: value.message,
    status,
  };
};

export const IDEMPOTENCY_IN_PROGRESS_CODE = "idempotency_in_progress" as const;

export const IDEMPOTENCY_KEY_REUSED_CODE = "idempotency_key_reused" as const;

/** The version has fewer changed sections than the one asked for. */
export const VERSION_CHANGE_SECTION_NOT_FOUND_ERROR_CODE =
  "version_change_section_not_found" as const;

/** The version before this one holds no DOCX file to compare it with. */
export const VERSION_PREDECESSOR_NOT_DOCX_ERROR_CODE =
  "version_predecessor_not_docx" as const;

/** The version before this one is another than the client counted from. */
export const VERSION_PREDECESSOR_CHANGED_ERROR_CODE =
  "version_predecessor_changed" as const;

/** The notes of two versions differ, and one version's cannot be read. */
export const VERSION_NOTES_UNREAD_ERROR_CODE = "version_notes_unread" as const;

/** The version holds several DOCX files, and the request names none. */
export const VERSION_FILE_REQUIRED_ERROR_CODE =
  "version_file_required" as const;

export const SAVED_SEARCH_NOT_FOUND_ERROR_CODE =
  "saved_search_not_found" as const;
