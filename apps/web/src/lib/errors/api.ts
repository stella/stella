import {
  isTaggedError,
  panic,
  Result,
  TaggedError,
  UnhandledException,
} from "better-result";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { CHAT_TRANSPORT_ERROR_CODE } from "@stll/anonymize-chat/transport-error";
import type { ChatTransportErrorCode } from "@stll/anonymize-chat/transport-error";
import { ApiProtocolFailure, type ApiTransportError } from "@stll/api-client";
import {
  ACTION_ADMISSION_REFUSALS,
  isActionAdmissionCode,
} from "@stll/api-contract/action-admission";
import {
  SKILL_FROM_CHAT_REFUSAL_CODE,
  SKILL_PROPOSAL_NOT_FOUND_CODE,
  SKILL_RESOURCE_REFUSAL_CODE,
  SKILL_SOURCE_UNREACHABLE_CODE,
} from "@stll/api-contract/agent-skills";
import {
  AI_ERROR_KINDS,
  AI_FAILURE_CODES,
  aiErrorKindFromMessage,
  isFixedInAISettings,
} from "@stll/api-contract/ai-errors";
import type { AISettingsFailureKind } from "@stll/api-contract/ai-errors";
import { CHAT_QUEUE_ERROR_CODE } from "@stll/api-contract/chat-queue";
import {
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  type ChatThreadShareRefusalCode,
} from "@stll/api-contract/chat-thread-shares";
import { CORRESPONDENCE_SOURCE_CHANGED_CODE } from "@stll/api-contract/correspondence";
import { ORGANIZATION_DATA_BOX_REFUSAL_CODE } from "@stll/api-contract/data-box-codes";
import {
  API_FILE_SECURITY_REJECTED_ERROR_CODE,
  API_VALIDATION_ERROR_CODE,
  API_VERSION_CONFLICT_ERROR_CODE,
  type ApiValidationIssue,
  CATEGORY_LIMIT_REACHED_CODE,
  CATEGORY_NOT_FOUND_ERROR_CODE,
  CHAT_INPUT_REFUSAL_CODE,
  CHAT_MESSAGE_EMPTY_ERROR_CODE,
  type ChatInputRefusalCode,
  CLAUSE_DIRECTIVES_INVALID_CODE,
  CLAUSE_LIMIT_ERROR_CODE,
  CLAUSE_VERSION_LIMIT_ERROR_CODE,
  DOCUMENT_PROCESSING_LIMIT_EXCEEDED_CODE,
  ENCRYPTED_CONTENT_ERROR_CODE,
  IDEMPOTENCY_IN_PROGRESS_CODE,
  IDEMPOTENCY_KEY_REUSED_CODE,
  MATTER_DELETION_BUSY_CODE,
  MEMBER_REMOVAL_BUSY_CODE,
  normalizeApiError,
  parseApiErrorValue,
  parseApiValidationIssues,
  PREVIEW_UNAVAILABLE_ERROR_CODE,
  SAVED_SEARCH_NOT_FOUND_ERROR_CODE,
  SERVICE_BUSY_CODE,
} from "@stll/api-contract/error";
import { creditLimitSchema } from "@stll/api-contract/handler-refusal";
import { HOSTED_CHECKOUT_REFUSAL_CODE } from "@stll/api-contract/hosted-checkout";
import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import {
  LIBRARY_COLLECTION_LIMIT_REACHED_CODE,
  LIBRARY_TITLE_PAGE_UNREADABLE_CODE,
} from "@stll/api-contract/library";
import {
  MATTER_STEWARD_HANDOVER_REQUIRED_CODE,
  MATTER_VISIBILITY_WIDENING_UNCONFIRMED_CODE,
} from "@stll/api-contract/matter-visibility";
import { MODEL_RUN_CAP_CODES } from "@stll/api-contract/model-run-caps";
import type { ModelRunCapCode } from "@stll/api-contract/model-run-caps";
import { ORGANIZATION_GROUP_ERROR } from "@stll/api-contract/organization-groups";
import { LETTERHEAD_NOT_APPLIED_CODE } from "@stll/api-contract/organization-letterhead";
import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";
import {
  FILE_PROPERTY_TYPE_IMMUTABLE_CODE,
  PROPERTY_OPTION_IN_USE_CODE,
} from "@stll/api-contract/property-policy";
import { providerDiagnosticSchema } from "@stll/api-contract/provider-setup";
import type { ProviderDiagnostic } from "@stll/api-contract/provider-setup";
import {
  PUBLIC_COUNTRY_UNAVAILABLE_CODE,
  type PublicCountryUnavailable,
  publicCountryUnavailableSchema,
  type PublicLawDomain,
} from "@stll/api-contract/public-country-capability";
import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";
import {
  BROWSER_SITE_GRANT_REFUSAL_CODE,
  CHAT_LOCAL_RUN_REFUSAL,
  type ChatLocalRunRefusal,
  CREDIT_NOTE_EXCEEDS_ORIGINAL_CODE,
  MEMBER_ACCESS_LOST_CODE,
  MEMBER_AI_REFUSAL_CODE,
  REQUEST_OUT_OF_TIME_CODE,
  TIME_ENTRY_RATE_REQUIRED_CODE,
} from "@stll/api-contract/refusal-constants";
import type { ReportExportErrorCode } from "@stll/api-contract/report-export-error";
import {
  SELLER_LOGO_INVALID_CODE,
  SELLER_LOGO_REFUSAL_CODE,
  type SellerLogoRefusalCode,
} from "@stll/api-contract/seller-logo";
import {
  SHAREPOINT_REFUSAL_CODE,
  type SharepointRefusalCode,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE } from "@stll/api-contract/sharepoint-access";
import {
  BILLING_GUIDELINE_RESTRICTED_SKILL_CODE,
  SKILL_ACCESS_ERROR,
} from "@stll/api-contract/skill-access";
import {
  ORGANIZATION_SIGN_IN_REQUIRED_CODE,
  SSO_SETTINGS_REFUSAL_CODE,
  SSO_SIGN_IN_REQUIRED_CODE,
  type SsoSettingsRefusalCode,
} from "@stll/api-contract/sso-entry";
import { MATTER_CONTACT_CAPACITY_CODE } from "@stll/api-contract/workspace-contacts";
import { formatMoneyCents } from "@stll/money/display";

import {
  getCoreTranslator,
  getTranslator,
  getTranslatorLocale,
} from "@/i18n/translator";
import type { TranslationKey } from "@/i18n/types";
import { CHAT_PERMISSION_LEVEL_LABEL_KEYS } from "@/lib/ai-execution/chat-permission-levels";
import { AI_FAILURE_ERROR_KEYS } from "@/lib/errors/ai-failure";
import { API_ERROR_TAG } from "@/lib/errors/api-tag";
import { ClientOperationError } from "@/lib/errors/client";
import { INVOICE_ISSUE_ERROR_KEYS } from "@/lib/errors/invoice-issue";
import {
  ACTION_ADMISSION_ERROR_KEYS,
  STATUS_ERROR_KEYS,
  STATUS_TO_KEY,
  translateError,
} from "@/lib/errors/localization";
import { uploadFileTooLargeMessage } from "@/lib/files/upload-file-validation";

type APIErrorFields = {
  code?: string | undefined;
  status: number;
  message: string;
  rawMessage?: string | undefined;
  details?: Record<string, unknown> | undefined;
  providerDiagnostic?: ProviderDiagnostic | undefined;
  /** Set when no usable answer arrived; see {@link APIErrorOrigin}. */
  transportKind?: ApiTransportError["kind"] | undefined;
  cause?: unknown;
};

/**
 * The status and the transport failure that can occur together. An answer has
 * a status and no failure. A request without an answer has status 0, except
 * that a `protocol` failure keeps the status a proxy refused with. A literal
 * status 0 therefore needs its `transportKind`.
 */
type APIErrorOrigin<Status extends number> =
  | {
      status: Status extends 0 ? never : Status;
      transportKind?: undefined;
    }
  | { status: number; transportKind: "protocol" }
  | {
      status: 0;
      transportKind: Exclude<ApiTransportError["kind"], "protocol">;
    };

/**
 * `Status` only carries a literal status to the check in the constructor. A
 * status known only as a number, such as one read back from a page's data, is
 * checked as it arrives: 0 without a reason is a request that got no answer,
 * never a refusal the server confirmed.
 */
export class APIError<Status extends number = number> extends TaggedError(
  API_ERROR_TAG,
)<APIErrorFields> {
  constructor(
    fields: Omit<APIErrorFields, "status" | "transportKind"> &
      APIErrorOrigin<Status>,
  ) {
    super(
      fields.status === 0 && fields.transportKind === undefined
        ? { ...fields, transportKind: "network" }
        : fields,
    );
  }
}

/** How an error's request ended, in the form its constructor takes. */
export const apiErrorOrigin = ({
  status,
  transportKind,
}: Pick<APIError, "status" | "transportKind">) => {
  switch (transportKind) {
    case undefined:
      return { status, transportKind };
    case "protocol":
      return { status, transportKind };
    case "network":
    case "timeout":
    case "aborted":
      return status === 0
        ? ({ status: 0, transportKind } as const)
        : panic(
            `A request without an answer has no status, got ${String(status)}`,
          );
    default:
      transportKind satisfies never;
      return panic("Unknown API transport kind", transportKind);
  }
};

/** The server may have applied the write before its reply was lost. */
export const isUnconfirmedWriteError = (
  error: unknown,
): error is APIError & { transportKind: "network" | "timeout" } =>
  APIError.is(error) &&
  (error.transportKind === "network" || error.transportKind === "timeout");

/** Work that was called off, whether or not `Result.tryPromise` wrapped it. */
export const isCancellation = (error: unknown): boolean => {
  const thrown = UnhandledException.is(error) ? error.cause : error;
  return (
    (APIError.is(thrown) && thrown.transportKind === "aborted") ||
    (typeof DOMException !== "undefined" &&
      thrown instanceof DOMException &&
      thrown.name === "AbortError")
  );
};

const MAX_API_RETRY_COUNT = 3;
const CLIENT_ERROR_STATUS = 400;
export const HTTP_TOO_MANY_REQUESTS = 429;
const SERVER_ERROR_STATUS = 500;

const isClientErrorStatus = (status: number): boolean =>
  status >= CLIENT_ERROR_STATUS && status < SERVER_ERROR_STATUS;

export const shouldRetryAPIRequest = (
  failureCount: number,
  error: unknown,
): boolean => {
  if (APIError.is(error) && error.code === PUBLIC_COUNTRY_UNAVAILABLE_CODE) {
    return false;
  }
  if (APIError.is(error) && isActionAdmissionCode(error.code)) {
    return (
      failureCount < MAX_API_RETRY_COUNT &&
      ACTION_ADMISSION_REFUSALS[error.code].retryable
    );
  }
  if (APIError.is(error) && error.transportKind !== undefined) {
    if (failureCount >= MAX_API_RETRY_COUNT) {
      return false;
    }
    if (error.transportKind === "protocol") {
      // A proxy can answer a read with an HTML error page. A write may already have committed.
      return (
        ApiProtocolFailure.is(error.cause) &&
        error.cause.method === "GET" &&
        (error.cause.httpStatus === HTTP_TOO_MANY_REQUESTS ||
          error.cause.httpStatus >= SERVER_ERROR_STATUS)
      );
    }
    return isUnconfirmedWriteError(error);
  }
  // Any other typed error is a deliberate outcome (a disabled surface, a
  // refused operation), never a transient one: asking again cannot change it.
  if (!APIError.is(error) && isTaggedError(error)) {
    return false;
  }
  return (
    failureCount < MAX_API_RETRY_COUNT &&
    (!APIError.is(error) ||
      error.status === HTTP_TOO_MANY_REQUESTS ||
      error.status >= 500)
  );
};

const SERVICE_UNAVAILABLE_STATUS = 503;
const DEFAULT_RETRY_BASE_MS = 1000;
const DEFAULT_RETRY_MAX_MS = 30_000;
/** The body field a refusal's `Retry-After` is carried in. */
export const RETRY_AFTER_MS_DETAIL = "retryAfterMs";

/** A `Retry-After` in seconds as a delay, or nothing when it says no such thing. */
export const retryAfterMsFrom = (headers: Headers): number | undefined => {
  const seconds = parseIntegerToken(headers.get("retry-after"), {
    sign: "unsigned",
  });
  return Result.isOk(seconds) ? seconds.value * 1000 : undefined;
};

/** How long a 503 said to wait before asking again, when it said. */
export const serviceBusyRetryAfterMs = (error: unknown): number | undefined => {
  if (!APIError.is(error) || error.status !== SERVICE_UNAVAILABLE_STATUS) {
    return undefined;
  }
  const value = error.details?.[RETRY_AFTER_MS_DETAIL];
  return typeof value === "number" ? value : undefined;
};

/** TanStack's default backoff, unless the server named a delay. */
export const apiRetryDelayMs = (attemptIndex: number, error: unknown): number =>
  serviceBusyRetryAfterMs(error) ??
  Math.min(DEFAULT_RETRY_BASE_MS * 2 ** attemptIndex, DEFAULT_RETRY_MAX_MS);

/**
 * The server's retry delay: the same, but never longer than the backoff cap,
 * however long the API asked. A server read retries for a page being
 * rendered, which has a deadline of its own and holds a render slot while
 * it waits.
 */
export const serverApiRetryDelayMs = (
  attemptIndex: number,
  error: unknown,
): number =>
  Math.min(apiRetryDelayMs(attemptIndex, error), DEFAULT_RETRY_MAX_MS);

export type ToAPIErrorProps = {
  status: number;
  value: unknown;
  kind?: ApiTransportError["kind"] | undefined;
  cause?: unknown;
};

export type ApiResponse<T> =
  { data: T; error: null } | { data: null; error: ToAPIErrorProps };

/**
 * Unwraps an API client response: throws a localized {@link APIError} when the
 * response carries an error, otherwise returns `response.data`.
 *
 * `T` is inferred from the response's success branch, so nullable payloads (e.g.
 * public-law endpoints whose `data` is `X | null`) keep their nullability at the
 * call site. Do not pass an explicit type argument; let inference flow.
 */
export function unwrapApiResponse<T>(response: ApiResponse<T>): T {
  if (response.error) {
    throw toAPIError(response.error);
  }
  return response.data;
}

/** The record changed since the person read it, and nothing was written. */
export const isVersionConflict = (error: unknown): error is APIError =>
  APIError.is(error) && error.code === API_VERSION_CONFLICT_ERROR_CODE;

/**
 * An edit refused because its record is no longer as it was read: it has
 * another version, or left the place it was read from.
 */
export const isRecordChanged = (error: unknown): error is APIError =>
  isVersionConflict(error) || (APIError.is(error) && error.status === 404);

/**
 * Runs a write decided on what a dialog showed. A record that changed since
 * ends the question without the write; every other failure is thrown on.
 */
export const writtenUnlessChanged = async (
  run: () => Promise<unknown>,
): Promise<"written" | "changed"> =>
  await run().then(
    () => "written" as const,
    (error: unknown) => {
      if (isVersionConflict(error)) {
        return "changed" as const;
      }
      throw error;
    },
  );

/**
 * Runs a delete. An answer that the item itself is gone is the outcome the
 * person asked for: someone else, or an earlier attempt whose reply was lost,
 * already removed it. Any other not-found, such as a feature the person can no
 * longer use, stays a failure, so the caller names the item's own code.
 */
export const deletedOrGone = async <T>(
  goneCode: Extract<ApiRefusalCode, `${string}_not_found`>,
  run: () => Promise<T>,
): Promise<T | null> =>
  await run().catch((error: unknown) => {
    if (APIError.is(error) && error.code === goneCode) {
      return null;
    }
    throw error;
  });

/** The status a proxy refused with, when its answer was not the API's own. */
const protocolRefusalStatus = (cause: unknown): number | undefined =>
  ApiProtocolFailure.is(cause) && cause.httpStatus >= CLIENT_ERROR_STATUS
    ? cause.httpStatus
    : undefined;

export const toAPIError = (error: ToAPIErrorProps): APIError => {
  if (error.kind !== undefined) {
    const refusalStatus = protocolRefusalStatus(error.cause);
    const t = getCoreTranslator();
    let message: string;
    switch (error.kind) {
      case "network":
        message = t("common.networkError");
        break;
      case "timeout":
        message = t("transportErrors.timeout");
        break;
      case "protocol":
        message =
          refusalStatus === undefined
            ? t("errors.api.unknown")
            : localizeAPIError({ status: refusalStatus });
        break;
      case "aborted":
        message = "Request aborted";
        break;
      default:
        error.kind satisfies never;
        panic("Unknown API transport kind", error.kind);
    }
    return new APIError({
      ...apiErrorOrigin({
        status: refusalStatus ?? error.status,
        transportKind: error.kind,
      }),
      cause: error.cause,
      message,
    });
  }
  const { status, value } = error;
  const normalized = normalizeApiError({
    status,
    value: parseApiErrorValue(value),
  });
  const { code, details, rawMessage } = normalized;
  const countryRefusal =
    code === PUBLIC_COUNTRY_UNAVAILABLE_CODE
      ? v.safeParse(publicCountryUnavailableSchema, value)
      : undefined;
  const diagnosticValue = details?.["providerDiagnostic"];
  const diagnostic =
    diagnosticValue === undefined
      ? undefined
      : v.safeParse(providerDiagnosticSchema, diagnosticValue);
  let malformedResponse =
    countryRefusal?.success === false
      ? {
          action: "parse-public-country-unavailable",
          message: "Invalid public country unavailability response",
        }
      : null;
  if (malformedResponse === null && diagnostic?.success === false) {
    malformedResponse = {
      action: "parse-provider-diagnostic",
      message: "Invalid provider diagnostic response",
    };
  }
  if (malformedResponse !== null) {
    throw new ClientOperationError(malformedResponse);
  }
  return new APIError({
    ...(diagnostic?.success ? { providerDiagnostic: diagnostic.output } : {}),
    ...(code === undefined ? {} : { code }),
    ...(details === undefined ? {} : { details }),
    ...(rawMessage === undefined ? {} : { rawMessage }),
    status: normalized.status,
    message: countryRefusal?.success
      ? translateError(
          PUBLIC_COUNTRY_ERROR_KEYS[countryRefusal.output.domain][
            countryRefusal.output.reason
          ],
        )
      : localizeAPIError({ code, details, status: normalized.status }),
  });
};

const PUBLIC_COUNTRY_ERROR_KEYS = {
  caseLaw: {
    identity_public: "errors.api.caseLawIdentityOnly",
    pending_public: "errors.api.caseLawCountryUnavailable",
    withdrawn: "errors.api.caseLawCountryUnavailable",
    pages_public: "errors.api.caseLawSearchUnavailable",
  },
  legislation: {
    identity_public: "errors.api.legislationIdentityOnly",
    pending_public: "errors.api.legislationCountryUnavailable",
    withdrawn: "errors.api.legislationCountryUnavailable",
    pages_public: "errors.api.legislationSearchUnavailable",
  },
} as const satisfies Record<
  PublicLawDomain,
  Record<PublicCountryUnavailable["reason"], TranslationKey>
>;

const RAW_INTERNAL_TOOL_ERROR_CODE = {
  legalSourceStructuralRepairRequired:
    "legal_source_structural_repair_required",
} as const;

/** An organization's run caps, whichever feature's run was refused. */
const MODEL_RUN_CAP_ERROR_KEYS = {
  [MODEL_RUN_CAP_CODES.active]: "errors.apiCodes.runActiveLimitReached",
  [MODEL_RUN_CAP_CODES.daily]: "errors.apiCodes.runDailyLimitReached",
} as const satisfies Record<ModelRunCapCode, TranslationKey>;

/** Why a chat turn bound for the member's computer was refused. */
const CHAT_LOCAL_RUN_REFUSAL_ERROR_KEYS = {
  [CHAT_LOCAL_RUN_REFUSAL.unavailable]: "chat.localRun.refusalUnavailable",
  [CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit]:
    "chat.localRun.refusalPermissionAboveLimit",
  [CHAT_LOCAL_RUN_REFUSAL.organizationOff]:
    "chat.localRun.refusalOrganizationOff",
  [CHAT_LOCAL_RUN_REFUSAL.computerBusy]: "chat.consult.error.desktopBusy",
  [CHAT_LOCAL_RUN_REFUSAL.conflictingRunMode]:
    "chat.localRun.refusalConflictingRunMode",
  [CHAT_LOCAL_RUN_REFUSAL.folderUnavailable]:
    "chat.localRun.refusalFolderUnavailable",
} as const satisfies Record<ChatLocalRunRefusal, TranslationKey>;

/** Why a chat turn was refused before it started, with what the person can do. */
const CHAT_INPUT_REFUSAL_ERROR_KEYS = {
  [CHAT_INPUT_REFUSAL_CODE.activeFileNoText]: "chat.sendErrorActiveFileNoText",
  [CHAT_INPUT_REFUSAL_CODE.activeFileTooLarge]:
    "chat.sendErrorActiveFileTooLarge",
  [CHAT_INPUT_REFUSAL_CODE.agentRunAtPlan]: "chat.sendErrorAgentRunAtPlan",
  [CHAT_INPUT_REFUSAL_CODE.agentRunsDisabled]:
    "chat.sendErrorAgentRunsDisabled",
  [CHAT_INPUT_REFUSAL_CODE.attachmentNoText]: "chat.sendErrorAttachmentNoText",
  [CHAT_INPUT_REFUSAL_CODE.attachmentUnsupported]:
    "chat.sendErrorAttachmentUnsupported",
  [CHAT_INPUT_REFUSAL_CODE.documentUnsupported]:
    "chat.sendErrorDocumentUnsupported",
  [CHAT_INPUT_REFUSAL_CODE.imageInvalid]: "chat.sendErrorImageInvalid",
  [CHAT_INPUT_REFUSAL_CODE.imageUnsupported]: "chat.sendErrorImageUnsupported",
  [CHAT_INPUT_REFUSAL_CODE.pdfHiddenText]: "chat.sendErrorPdfHiddenText",
  [CHAT_INPUT_REFUSAL_CODE.pdfNotChecked]: "chat.sendErrorPdfNotChecked",
  [CHAT_INPUT_REFUSAL_CODE.toolsUnsupported]: "chat.sendErrorToolsUnsupported",
} as const satisfies Record<ChatInputRefusalCode, TranslationKey>;

/**
 * Why sharing a chat, changing a role, ending a share, leaving one or acting
 * in a chat shared with the caller was refused.
 */
const CHAT_THREAD_SHARE_REFUSAL_ERROR_KEYS = {
  [CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeNotMember]:
    "errors.apiCodes.chatShareInviteeNotMember",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeLacksMatterAccess]:
    "errors.apiCodes.chatShareInviteeLacksMatterAccess",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeIsOwner]:
    "errors.apiCodes.chatShareInviteeIsOwner",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.alreadyParticipant]:
    "errors.apiCodes.chatShareAlreadyParticipant",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.limitReached]:
    "errors.apiCodes.chatShareLimitReached",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.notParticipant]:
    "errors.apiCodes.chatShareNotParticipant",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.threadHasNoMatter]:
    "errors.apiCodes.chatShareThreadHasNoMatter",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.notSharedWithMatter]:
    "errors.apiCodes.chatShareNotSharedWithMatter",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.matterShareCannotBeLeft]:
    "errors.apiCodes.chatShareMatterShareCannotBeLeft",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.ownerOnly]:
    "errors.apiCodes.chatShareOwnerOnly",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.viewOnly]:
    "errors.apiCodes.chatShareViewOnly",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.coworkUnavailableForLocalRun]:
    "errors.apiCodes.chatShareCoworkUnavailableForLocalRun",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.localRunUnavailableWhileCoworking]:
    "errors.apiCodes.chatShareLocalRunUnavailableWhileCoworking",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.scopeLocked]:
    "errors.apiCodes.chatShareScopeLocked",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.turnRunning]:
    "errors.apiCodes.chatShareTurnRunning",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.notQueuedMessageSender]:
    "errors.apiCodes.chatShareNotQueuedMessageSender",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.rewriteWhileQueued]:
    "errors.apiCodes.chatShareRewriteWhileQueued",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.rewriteTooLong]:
    "errors.apiCodes.chatShareRewriteTooLong",
  [CHAT_THREAD_SHARE_REFUSAL_CODE.notTurnSender]:
    "errors.apiCodes.chatShareNotTurnSender",
  [CHAT_QUEUE_ERROR_CODE.senderFull]: "errors.apiCodes.chatQueueSenderFull",
} as const satisfies Record<
  ChatThreadShareRefusalCode | typeof CHAT_QUEUE_ERROR_CODE.senderFull,
  TranslationKey
>;

/** Why a SharePoint or OneDrive read or import was refused. */
const SHAREPOINT_REFUSAL_ERROR_KEYS = {
  [SHAREPOINT_REFUSAL_CODE.notConnected]:
    "errors.apiCodes.sharepointNotConnected",
  [SHAREPOINT_REFUSAL_CODE.reconnectRequired]:
    "errors.apiCodes.sharepointReconnectRequired",
  [SHAREPOINT_REFUSAL_CODE.accountRefused]:
    "errors.apiCodes.sharepointAccountRefused",
  [SHAREPOINT_REFUSAL_CODE.accessDenied]:
    "errors.apiCodes.sharepointAccessDenied",
  [SHAREPOINT_REFUSAL_CODE.notFound]: "errors.apiCodes.sharepointNotFound",
  [SHAREPOINT_REFUSAL_CODE.throttled]: "errors.apiCodes.sharepointThrottled",
  [SHAREPOINT_REFUSAL_CODE.invalidCursor]:
    "errors.apiCodes.sharepointInvalidCursor",
  [SHAREPOINT_REFUSAL_CODE.notAFile]: "errors.apiCodes.sharepointNotAFile",
  [SHAREPOINT_REFUSAL_CODE.fileTooLarge]:
    "errors.apiCodes.sharepointFileTooLarge",
  [SHAREPOINT_REFUSAL_CODE.syncUnavailable]:
    "errors.apiCodes.sharepointSyncUnavailable",
  [SHAREPOINT_REFUSAL_CODE.notLinked]: "errors.apiCodes.sharepointNotLinked",
  [SHAREPOINT_REFUSAL_CODE.notSynced]: "errors.apiCodes.sharepointNotSynced",
  [SHAREPOINT_REFUSAL_CODE.noFileContent]:
    "errors.apiCodes.sharepointNoFileContent",
  [SHAREPOINT_REFUSAL_CODE.remoteDeleted]:
    "errors.apiCodes.sharepointRemoteDeleted",
  [SHAREPOINT_REFUSAL_CODE.linkChanged]:
    "errors.apiCodes.sharepointLinkChanged",
  [SHAREPOINT_REFUSAL_CODE.remoteChanged]:
    "errors.apiCodes.sharepointRemoteChanged",
  [SHAREPOINT_REFUSAL_CODE.remoteLocked]:
    "errors.apiCodes.sharepointRemoteLocked",
  [SHAREPOINT_REFUSAL_CODE.writeNotGranted]:
    "errors.apiCodes.sharepointWriteNotGranted",
  [SHAREPOINT_REFUSAL_CODE.quotaExceeded]:
    "errors.apiCodes.sharepointQuotaExceeded",
  [SHAREPOINT_REFUSAL_CODE.conflictNotFound]:
    "errors.apiCodes.sharepointConflictNotFound",
  [SHAREPOINT_REFUSAL_CODE.conflictAwaitingPull]:
    "errors.apiCodes.sharepointConflictAwaitingPull",
  [SHAREPOINT_REFUSAL_CODE.conflictVersionDeleted]:
    "errors.apiCodes.sharepointConflictVersionDeleted",
  [SHAREPOINT_REFUSAL_CODE.conflictNotComparable]:
    "errors.apiCodes.sharepointConflictNotComparable",
  [SHAREPOINT_REFUSAL_CODE.localVersionUnsynced]:
    "errors.apiCodes.sharepointLocalVersionUnsynced",
  [SHAREPOINT_REFUSAL_CODE.alreadyLinked]:
    "errors.apiCodes.sharepointAlreadyLinked",
  [SHAREPOINT_REFUSAL_CODE.invalidFileName]:
    "errors.apiCodes.sharepointInvalidFileName",
  [SHAREPOINT_REFUSAL_CODE.nameTaken]: "errors.apiCodes.sharepointNameTaken",
  [SHAREPOINT_REFUSAL_CODE.destinationDenied]:
    "errors.apiCodes.sharepointDestinationDenied",
  [SHAREPOINT_REFUSAL_CODE.writeRunNotFound]: "errors.api.notFound",
} as const satisfies Record<SharepointRefusalCode, TranslationKey>;

/**
 * Why an issuer profile's logo was refused or could not be printed: total
 * over the contract's refusal codes and its per-reason invalid-upload codes,
 * so a new reason cannot ship without its message.
 */
const SELLER_LOGO_REFUSAL_ERROR_KEYS = {
  [SELLER_LOGO_INVALID_CODE.unreadable_svg]:
    "errors.apiCodes.sellerLogoUnreadableSvg",
  [SELLER_LOGO_INVALID_CODE.external_reference]:
    "errors.apiCodes.sellerLogoExternalReference",
  [SELLER_LOGO_INVALID_CODE.empty_drawing]:
    "errors.apiCodes.sellerLogoEmptyDrawing",
  [SELLER_LOGO_INVALID_CODE.unreadable_image]:
    "errors.apiCodes.sellerLogoUnreadableImage",
  [SELLER_LOGO_INVALID_CODE.oversized_image]:
    "errors.apiCodes.sellerLogoOversizedImage",
  [SELLER_LOGO_INVALID_CODE.unsupported_type]:
    "errors.apiCodes.sellerLogoUnsupportedType",
  [SELLER_LOGO_REFUSAL_CODE.uploadUnavailable]:
    "errors.apiCodes.sellerLogoUploadUnavailable",
  [SELLER_LOGO_REFUSAL_CODE.unreadable]:
    "errors.apiCodes.invoiceSellerLogoUnreadable",
} as const satisfies Record<SellerLogoRefusalCode, TranslationKey>;

/** Why the organization's SSO settings refused a change, in plain words. */
const SSO_SETTINGS_REFUSAL_ERROR_KEYS = {
  [SSO_SETTINGS_REFUSAL_CODE.invalidConfig]: "errors.apiCodes.ssoInvalidConfig",
  [SSO_SETTINGS_REFUSAL_CODE.lastProviderWhileRequired]:
    "errors.apiCodes.ssoLastProviderWhileRequired",
  [SSO_SETTINGS_REFUSAL_CODE.providerInUseWhileRequired]:
    "errors.apiCodes.ssoProviderInUseWhileRequired",
  [SSO_SETTINGS_REFUSAL_CODE.providerLimitReached]:
    "errors.apiCodes.ssoProviderLimitReached",
  [SSO_SETTINGS_REFUSAL_CODE.domainLimitReached]:
    "errors.apiCodes.ssoDomainLimitReached",
  [SSO_SETTINGS_REFUSAL_CODE.providerRequired]:
    "errors.apiCodes.ssoProviderRequired",
  [SSO_SETTINGS_REFUSAL_CODE.membersNotSignedIn]:
    "errors.apiCodes.ssoMembersNotSignedIn",
  [SSO_SETTINGS_REFUSAL_CODE.providerNotFound]: STATUS_ERROR_KEYS.notFound,
  [SSO_SETTINGS_REFUSAL_CODE.providerAlreadyExists]: STATUS_ERROR_KEYS.conflict,
  [SSO_SETTINGS_REFUSAL_CODE.domainNotFound]: STATUS_ERROR_KEYS.notFound,
  [SSO_SETTINGS_REFUSAL_CODE.domainAlreadyExists]:
    "errors.apiCodes.ssoDomainAlreadyExists",
  [SSO_SETTINGS_REFUSAL_CODE.domainVerifiedElsewhere]:
    "errors.apiCodes.ssoDomainVerifiedElsewhere",
  [SSO_SETTINGS_REFUSAL_CODE.domainDnsFailed]:
    "errors.apiCodes.ssoDomainDnsFailed",
  [SSO_SETTINGS_REFUSAL_CODE.oidcInvalidUrl]: "errors.apiCodes.ssoInvalidUrl",
  [SSO_SETTINGS_REFUSAL_CODE.oidcInvalidDocument]:
    "errors.apiCodes.ssoOidcInvalidDocument",
  [SSO_SETTINGS_REFUSAL_CODE.oidcIssuerMismatch]:
    "errors.apiCodes.ssoOidcIssuerMismatch",
  [SSO_SETTINGS_REFUSAL_CODE.oidcUnsupportedIssuer]:
    "errors.apiCodes.ssoOidcUnsupportedIssuer",
  [SSO_SETTINGS_REFUSAL_CODE.oidcFetchFailed]:
    "errors.apiCodes.ssoProviderUnreachable",
  [SSO_SETTINGS_REFUSAL_CODE.samlMetadataInvalidUrl]:
    "errors.apiCodes.ssoInvalidUrl",
  [SSO_SETTINGS_REFUSAL_CODE.samlMetadataInvalidDocument]:
    "errors.apiCodes.ssoSamlMetadataInvalidDocument",
  [SSO_SETTINGS_REFUSAL_CODE.samlMetadataFetchFailed]:
    "errors.apiCodes.ssoProviderUnreachable",
  [SSO_SETTINGS_REFUSAL_CODE.pendingNotFound]: STATUS_ERROR_KEYS.notFound,
  [SSO_SETTINGS_REFUSAL_CODE.seatLimitReached]:
    "errors.apiCodes.ssoSeatLimitReached",
  [SSO_SETTINGS_REFUSAL_CODE.memberLimitReached]:
    "errors.apiCodes.ssoMemberLimitReached",
  [SSO_SETTINGS_REFUSAL_CODE.requestProviderRemoved]:
    "errors.apiCodes.ssoRequestProviderRemoved",
  [SSO_SETTINGS_REFUSAL_CODE.alreadyReviewed]:
    "errors.apiCodes.ssoAlreadyReviewed",
  [SSO_SETTINGS_REFUSAL_CODE.scimTokenNotFound]: STATUS_ERROR_KEYS.notFound,
  [SSO_SETTINGS_REFUSAL_CODE.scimTokenLimitReached]:
    "errors.apiCodes.scimTokenLimitReached",
  [SSO_SETTINGS_REFUSAL_CODE.scimTokenNotActive]: STATUS_ERROR_KEYS.conflict,
  [SSO_SETTINGS_REFUSAL_CODE.scimOperationFailed]:
    "errors.apiCodes.scimOperationFailed",
} as const satisfies Record<SsoSettingsRefusalCode, TranslationKey>;

/** What each refusal at the anonymized boundary tells the member. */
export const CHAT_TRANSPORT_ERROR_KEYS = {
  [CHAT_TRANSPORT_ERROR_CODE.thirdPartyBoundaryRefusal]:
    "chat.sendErrorAnonymizationBlocked",
  [CHAT_TRANSPORT_ERROR_CODE.earlierAttachmentRefusal]:
    "chat.sendErrorEarlierAttachment",
  [CHAT_TRANSPORT_ERROR_CODE.connectorToolNameRefusal]:
    "chat.sendErrorConnectorToolName",
  [CHAT_TRANSPORT_ERROR_CODE.anonymizedToolMediaRefusal]:
    "chat.sendErrorAnonymizedToolMedia",
  [CHAT_TRANSPORT_ERROR_CODE.agentRunAnonymizedRefusal]:
    "errors.apiCodes.agentRunAnonymizedRefusal",
  [CHAT_TRANSPORT_ERROR_CODE.localRunAnonymizedRefusal]:
    "errors.apiCodes.localRunAnonymizedRefusal",
  [CHAT_TRANSPORT_ERROR_CODE.anonymizationFailed]:
    "chat.sendErrorAnonymizationFailed",
  [CHAT_TRANSPORT_ERROR_CODE.anonymizationLimitReached]:
    "chat.sendErrorAnonymizationLimit",
} as const satisfies Record<ChatTransportErrorCode, TranslationKey>;

const CODE_ERROR_KEYS = {
  [TIME_ENTRY_RATE_REQUIRED_CODE]: "billing.rates.effectiveRateRequired",
  [IDEMPOTENCY_IN_PROGRESS_CODE]: "errors.apiCodes.idempotencyInProgress",
  [IDEMPOTENCY_KEY_REUSED_CODE]: "errors.apiCodes.idempotencyKeyReused",
  ...AI_FAILURE_ERROR_KEYS,
  ...CHAT_LOCAL_RUN_REFUSAL_ERROR_KEYS,
  [MEMBER_AI_REFUSAL_CODE.seatRequired]: "ai.keyRequired.seatRequired",
  [MEMBER_AI_REFUSAL_CODE.settingsUnreadable]:
    "ai.keyRequired.configUnreadable",
  [MEMBER_ACCESS_LOST_CODE.matter]: "errors.apiCodes.accessDenied",
  [MEMBER_ACCESS_LOST_CODE.role]: "errors.apiCodes.forbidden",
  [REQUEST_OUT_OF_TIME_CODE]: "transportErrors.timeout",
  ...CHAT_INPUT_REFUSAL_ERROR_KEYS,
  ...CHAT_TRANSPORT_ERROR_KEYS,
  ...MODEL_RUN_CAP_ERROR_KEYS,
  ...INVOICE_ISSUE_ERROR_KEYS,
  ...SHAREPOINT_REFUSAL_ERROR_KEYS,
  ...SELLER_LOGO_REFUSAL_ERROR_KEYS,
  ...SSO_SETTINGS_REFUSAL_ERROR_KEYS,
  ...CHAT_THREAD_SHARE_REFUSAL_ERROR_KEYS,
  // The page notice beside it names the way on, which depends on the page.
  [PAGE_MEMBER_CHANGED_CODE]: "session.otherOrganization.title",
  [FILE_PROPERTY_TYPE_IMMUTABLE_CODE]:
    "errors.apiCodes.filePropertyTypeImmutable",
  // `optionsInUseMessage` names the options and the columns.
  [PROPERTY_OPTION_IN_USE_CODE]: "errors.actionFailed",
  [MATTER_CONTACT_CAPACITY_CODE.reached]:
    "errors.apiCodes.matterContactCapacityReached",
  [MATTER_CONTACT_CAPACITY_CODE.exceeded]:
    "errors.apiCodes.matterContactCapacityExceeded",
  [MATTER_VISIBILITY_WIDENING_UNCONFIRMED_CODE]:
    "errors.apiCodes.matterVisibilityWideningUnconfirmed",
  [SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE]:
    "errors.apiCodes.sharepointAccessWarningUnconfirmed",
  [MATTER_STEWARD_HANDOVER_REQUIRED_CODE]:
    "errors.apiCodes.matterStewardHandoverRequired",
  [CORRESPONDENCE_SOURCE_CHANGED_CODE]:
    "errors.apiCodes.correspondenceSourceChanged",
  [ORGANIZATION_DATA_BOX_REFUSAL_CODE.limitReached]:
    "errors.apiCodes.organizationDataBoxLimitReached",
  [ORGANIZATION_DATA_BOX_REFUSAL_CODE.changedConcurrently]:
    "errors.apiCodes.organizationDataBoxesChanged",
  [BROWSER_SITE_GRANT_REFUSAL_CODE.limitReached]:
    "errors.apiCodes.browserSiteGrantLimitReached",
  [CHAT_MESSAGE_EMPTY_ERROR_CODE]: "chat.sendErrorMessageEmpty",
  [CLAUSE_DIRECTIVES_INVALID_CODE]: "errors.apiCodes.clauseDirectivesInvalid",
  [CLAUSE_LIMIT_ERROR_CODE]: "clauses.limitReached",
  [CATEGORY_LIMIT_REACHED_CODE]: "templates.categoryLimitReached",
  [LIBRARY_COLLECTION_LIMIT_REACHED_CODE]:
    "internalLibrary.collectionLimitReached",
  [CATEGORY_NOT_FOUND_ERROR_CODE]: "templates.categoryMissing",
  [CLAUSE_VERSION_LIMIT_ERROR_CODE]: "clauses.versionLimitReached",
  [MATTER_DELETION_BUSY_CODE]: "errors.actionAdmission.concurrencyBusy",
  [MEMBER_REMOVAL_BUSY_CODE]: "errors.actionAdmission.concurrencyBusy",
  access_denied: "errors.apiCodes.accessDenied",
  vat_rate_missing: "errors.apiCodes.vatRateMissing",
  advance_deducted: "billing.invoices.deduction.advanceDeducted",
  advance_deduction_refused: "billing.invoices.deduction.refused",
  invoice_transition_unavailable:
    "errors.apiCodes.invoiceTransitionUnavailable",
  invoice_number_in_other_series: "errors.apiCodes.invoiceNumberInOtherSeries",
  invoice_number_taken: "errors.apiCodes.invoiceNumberTaken",
  invoice_number_taken_in_matter: "errors.apiCodes.invoiceNumberTakenInMatter",
  invoice_series_numbers_taken: "errors.apiCodes.invoiceSeriesNumbersTaken",
  number_series_next_numbers_used:
    "errors.apiCodes.numberSeriesNextNumbersUsed",
  invoice_replacement_live: "billing.invoices.removal.replacementLive",
  correction_credit_note_first:
    "billing.invoices.removal.replacementAfterCreditNote",
  [CREDIT_NOTE_EXCEEDS_ORIGINAL_CODE]:
    "billing.invoices.credit.exceedsOriginal",
  credit_note_lines_mixed: "billing.invoices.removal.creditNoteLinesMixed",
  credit_note_replacement_issued: "billing.invoices.removal.replacementIssued",
  credit_note_replacement_reopened:
    "billing.invoices.removal.replacementReopened",
  credit_note_seller_differs:
    "billing.invoices.removal.creditNoteSellerDiffers",
  invoice_refund_unavailable: "billing.refunds.unavailable",
  invoice_receipt_refunded: "billing.refunds.voidFirst",
  invoice_export_advance_deduction_unsupported:
    "billing.invoices.deduction.exportUnsupported",
  account_deletion_otp_expired: "errors.apiCodes.accountDeletionOtpExpired",
  account_deletion_otp_invalid: "errors.apiCodes.accountDeletionOtpInvalid",
  comment_mention_no_access: "errors.apiCodes.commentMentionNoAccess",
  chat_comment_mention_not_reader:
    "errors.apiCodes.chatCommentMentionNotReader",
  chat_message_not_found: "errors.apiCodes.chatMessageNotFound",
  comment_mention_document_closed:
    "errors.apiCodes.commentMentionDocumentClosed",
  [LEGAL_HOLD_ACTIVE]: "errors.apiCodes.legalHoldActive",
  account_deletion_sole_owner: "errors.apiCodes.accountDeletionSoleOwner",
  account_deletion_task_reassignment_invalid:
    "errors.apiCodes.accountDeletionTaskReassignmentInvalid",
  account_deletion_task_reassignment_limit_exceeded:
    "errors.apiCodes.accountDeletionTaskReassignmentLimitExceeded",
  ai_config_decision_invalid: "errors.apiCodes.aiConfigDecisionInvalid",
  ai_config_decision_validation_failed:
    "errors.apiCodes.aiConfigDecisionValidationFailed",
  ai_config_model_invalid: "errors.apiCodes.aiConfigModelInvalid",
  ai_config_provider_invalid: "errors.apiCodes.aiConfigProviderInvalid",
  ai_config_provider_unavailable: "errors.apiCodes.aiConfigProviderUnavailable",
  ai_config_provider_validation_failed:
    "errors.apiCodes.aiConfigProviderValidationFailed",
  anonymization_term_conflict: "errors.apiCodes.anonymizationTermConflict",
  anonymization_term_limit_reached:
    "errors.apiCodes.anonymizationTermLimitReached",
  document_mask_over_limit: "errors.apiCodes.documentMaskOverLimit",
  // `formerTypeNameMessage` names the type that had it.
  document_type_former_name_taken: "errors.apiCodes.documentTypeNameTaken",
  document_type_former_names_full:
    "errors.apiCodes.documentTypeFormerNamesFull",
  document_type_name_taken: "errors.apiCodes.documentTypeNameTaken",
  deepl_key_rejected: "errors.apiCodes.deeplKeyRejected",
  deepl_quota_exceeded: "errors.apiCodes.deeplQuotaExceeded",
  [ENCRYPTED_CONTENT_ERROR_CODE]: "errors.apiCodes.encryptedContent",
  entity_read_only: "workspaces.files.pdfSigning.readOnlyDescription",
  entity_transfer_folder_holds_list_items:
    "workspaces.copyToMatter.sourceFolderHoldsListItems",
  entity_transfer_list_item: "workspaces.copyToMatter.sourceListItem",
  [PREVIEW_UNAVAILABLE_ERROR_CODE]: "search.previewUnavailable",
  [API_FILE_SECURITY_REJECTED_ERROR_CODE]:
    "errors.apiCodes.fileSecurityRejected",
  [DOCUMENT_PROCESSING_LIMIT_EXCEEDED_CODE]:
    "errors.apiCodes.documentProcessingLimitExceeded",
  [SERVICE_BUSY_CODE]: "errors.apiCodes.serviceBusy",
  forbidden: "errors.apiCodes.forbidden",
  [HOSTED_CHECKOUT_REFUSAL_CODE.checkoutOpen]:
    "errors.apiCodes.hostedCheckoutOpen",
  [HOSTED_CHECKOUT_REFUSAL_CODE.subscriptionLive]:
    "errors.apiCodes.hostedSubscriptionLive",
  internal_server_error: "errors.apiCodes.internalServerError",
  legal_source_entity_limit_reached:
    "errors.apiCodes.legalSourceEntityLimitReached",
  legal_source_file_property_missing:
    "errors.apiCodes.legalSourceFilePropertyMissing",
  [LIBRARY_TITLE_PAGE_UNREADABLE_CODE]:
    "errors.apiCodes.libraryTitlePageUnreadable",
  [LETTERHEAD_NOT_APPLIED_CODE]: "errors.apiCodes.letterheadNotApplied",
  mcp_oauth_binding_invalid: "errors.apiCodes.mcpOAuthBindingInvalid",
  mcp_authorization_approval_required:
    "errors.apiCodes.mcpAuthorizationApprovalRequired",
  mcp_oauth_client_auth_unsupported:
    "errors.apiCodes.mcpOAuthClientAuthUnsupported",
  mcp_oauth_client_metadata_rejected:
    "errors.apiCodes.mcpOAuthClientMetadataRejected",
  mcp_oauth_code_grant_unsupported:
    "errors.apiCodes.mcpOAuthCodeGrantUnsupported",
  mcp_oauth_redirect_uri_refused: "errors.apiCodes.mcpOAuthRedirectUriRefused",
  mcp_oauth_registration_refused: "errors.apiCodes.mcpOAuthRegistrationRefused",
  mcp_oauth_registration_unusable:
    "errors.apiCodes.mcpOAuthRegistrationAnswerUnusable",
  memory_already_everywhere: "memory.everywhere.alreadySaved",
  memory_content_changed: "memory.everywhere.changed",
  memory_not_in_use: "memory.everywhere.changed",
  // `playbookTypeMessage` says it by the type's names; a type that no longer
  // exists has none.
  playbook_document_type_renamed: "workspaces.playbooks.runFailed",
  playbook_scope_unresolved: "workspaces.playbooks.runFailed",
  practice_jurisdiction_limit_reached:
    "errors.apiCodes.practiceJurisdictionLimitReached",
  provider_key_rejected: "errors.apiCodes.providerKeyRejected",
  provider_rate_limited: "errors.apiCodes.providerRateLimited",
  rate_limited: STATUS_ERROR_KEYS.rateLimited,
  signal_deadline_date_fixed: "errors.apiCodes.signalDeadlineDateFixed",
  signal_due_date_not_applicable: "errors.apiCodes.signalDueDateNotApplicable",
  [SKILL_FROM_CHAT_REFUSAL_CODE.anonymizedThread]:
    "errors.apiCodes.skillFromChatAnonymizedThread",
  [SKILL_FROM_CHAT_REFUSAL_CODE.emptyThread]:
    "errors.apiCodes.skillFromChatEmptyThread",
  [SKILL_FROM_CHAT_REFUSAL_CODE.localRunThread]:
    "errors.apiCodes.skillFromChatLocalRunThread",
  [SKILL_FROM_CHAT_REFUSAL_CODE.threadNotFound]:
    "errors.apiCodes.skillFromChatThreadNotFound",
  [SKILL_FROM_CHAT_REFUSAL_CODE.withdrawn]:
    "errors.apiCodes.skillFromChatWithdrawn",
  [SKILL_PROPOSAL_NOT_FOUND_CODE]: "errors.apiCodes.skillProposalNotFound",
  [SKILL_RESOURCE_REFUSAL_CODE.linksTooLarge]:
    "errors.apiCodes.skillResourceLinksTooLarge",
  [SKILL_SOURCE_UNREACHABLE_CODE]: "errors.apiCodes.skillSourceUnreachable",
  [SSO_SIGN_IN_REQUIRED_CODE]: "session.sso.signInRequiredDescription",
  [ORGANIZATION_SIGN_IN_REQUIRED_CODE]: "session.sso.different",
  usage_limit_exceeded: "errors.apiCodes.usageLimitExceeded",
  validation: STATUS_ERROR_KEYS.validation,
  [API_VERSION_CONFLICT_ERROR_CODE]: "errors.apiCodes.versionConflict",
  [BILLING_GUIDELINE_RESTRICTED_SKILL_CODE]:
    "errors.apiCodes.billingGuidelineRestrictedSkill",
  [SKILL_ACCESS_ERROR.billingGuideline]:
    "errors.apiCodes.skillAccessBillingGuideline",
  [SKILL_ACCESS_ERROR.forbidden]: "errors.apiCodes.skillAccessForbidden",
  [SKILL_ACCESS_ERROR.invalidCursor]: STATUS_ERROR_KEYS.validation,
  [SKILL_ACCESS_ERROR.reviewRequired]:
    "knowledge.agentSkills.share.reviewAgain",
  [SKILL_ACCESS_ERROR.pendingDraft]: "errors.apiCodes.skillAccessPendingDraft",
  [SKILL_ACCESS_ERROR.lastAdmin]: "errors.apiCodes.skillAccessLastAdmin",
  [SKILL_ACCESS_ERROR.notFound]: STATUS_ERROR_KEYS.notFound,
  [SKILL_ACCESS_ERROR.privateSkill]: "errors.apiCodes.skillAccessPrivateSkill",
  [ORGANIZATION_GROUP_ERROR.notFound]: STATUS_ERROR_KEYS.notFound,
  [ORGANIZATION_GROUP_ERROR.memberNotFound]: STATUS_ERROR_KEYS.notFound,
  [ORGANIZATION_GROUP_ERROR.nameTaken]:
    "settings.organization.knowhowGroupNameTaken",
  [ORGANIZATION_GROUP_ERROR.invalidCursor]: STATUS_ERROR_KEYS.validation,
  [SAVED_SEARCH_NOT_FOUND_ERROR_CODE]: STATUS_ERROR_KEYS.notFound,
} as const satisfies Record<string, TranslationKey> &
  Record<ReportExportErrorCode, TranslationKey>;

const USAGE_REJECTION_REASON_KEYS = {
  entitlement_inactive: CODE_ERROR_KEYS.usage_limit_exceeded,
  no_entitlement: CODE_ERROR_KEYS.usage_limit_exceeded,
  usage_limit_exceeded: CODE_ERROR_KEYS.usage_limit_exceeded,
} as const satisfies Record<string, TranslationKey>;

type AssertApiRefusalCode<T extends ApiRefusalCode> = T;
type KnownErrorCode = AssertApiRefusalCode<keyof typeof CODE_ERROR_KEYS>;

const isKnownErrorCode = (code: string): code is KnownErrorCode =>
  Object.hasOwn(CODE_ERROR_KEYS, code);

/** A known refusal's message; it names a permission level as the menu does. */
const knownErrorMessage = (code: KnownErrorCode): string =>
  code === CHAT_INPUT_REFUSAL_CODE.agentRunAtPlan
    ? getTranslator()(CODE_ERROR_KEYS[code], {
        askLevel: translateError(CHAT_PERMISSION_LEVEL_LABEL_KEYS.ask),
        planLevel: translateError(CHAT_PERMISSION_LEVEL_LABEL_KEYS.plan),
      })
    : translateError(CODE_ERROR_KEYS[code]);

const isUsageRejectionReason = (
  reason: string,
): reason is keyof typeof USAGE_REJECTION_REASON_KEYS =>
  Object.hasOwn(USAGE_REJECTION_REASON_KEYS, reason);

/** The localized message for a SharePoint refusal carried in a tool result. */
export const sharepointRefusalMessage = (code: SharepointRefusalCode): string =>
  translateError(SHAREPOINT_REFUSAL_ERROR_KEYS[code]);

/**
 * The localized message for a refusal code carried outside an HTTP error (a
 * per-item result of a batch), or `undefined` when the code has no message.
 */
export const apiCodeMessage = (code: string): string | undefined =>
  isKnownErrorCode(code) ? knownErrorMessage(code) : undefined;

/** The message for the first field a rejected request named. */
const validationIssueMessage = (issue: ApiValidationIssue): string => {
  const t = getCoreTranslator();
  switch (issue.constraint) {
    case "maxLength":
      return issue.limit === undefined
        ? t("errors.apiCodes.validationInvalid")
        : t("errors.apiCodes.validationTooLong", { limit: issue.limit });
    case "minLength":
      return issue.limit === undefined
        ? t("errors.apiCodes.validationInvalid")
        : t("errors.apiCodes.validationTooShort", { limit: issue.limit });
    case "maxBytes":
      return issue.limit === undefined
        ? t("errors.apiCodes.validationInvalid")
        : uploadFileTooLargeMessage(issue.limit);
    case "required":
      return t("errors.apiCodes.validationRequired");
    case "invalid":
      return t("errors.apiCodes.validationInvalid");
    default:
      issue.constraint satisfies never;
      return panic(
        `Unhandled validation constraint: ${String(issue.constraint)}`,
      );
  }
};

/**
 * The message for a rejected request's issue on one body field, or
 * `undefined` when the error is not a validation answer naming that field.
 * Forms show it under the matching input instead of only in a toast.
 */
export const apiFieldIssueMessage = (
  error: unknown,
  field: string,
): string | undefined => {
  if (
    !APIError.is(error) ||
    error.code !== API_VALIDATION_ERROR_CODE ||
    !isClientErrorStatus(error.status)
  ) {
    return undefined;
  }
  const issue = parseApiValidationIssues(error.details).find(
    (candidate) => candidate.field === field,
  );
  return issue === undefined ? undefined : validationIssueMessage(issue);
};

/**
 * Codes that only restate a 401 or 403. `permission_denied` is the API's
 * refusal for both; the status tells them apart, so the status-keyed message
 * is the right text. Any other code on those statuses refuses something else
 * (a wrong password is a 401 too) and stays with the caller's own wording.
 */
const AUTH_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "permission_denied",
  "SESSION_EXPIRED",
  "UNAUTHORIZED",
]);

type AuthRefusalCandidate = { code?: string | undefined; status: number };

/** Whether this is a plain refusal of who is asking, whatever the action. */
const isAuthRefusal = ({ code, status }: AuthRefusalCandidate): boolean =>
  (status === 401 || status === 403) &&
  (code === undefined || AUTH_REFUSAL_CODES.has(code));

/** The session behind this request is gone; signing in again answers it. */
export const isSessionRefusal = (candidate: AuthRefusalCandidate): boolean =>
  candidate.status === 401 && isAuthRefusal(candidate);

/** The page shows another member than the browser's session has open. */
export const isPageRefusal = ({ code }: Pick<APIError, "code">): boolean =>
  code === PAGE_MEMBER_CHANGED_CODE;

/**
 * Codes the auth server sets when it turns down a code the person typed. Each
 * form that asks for one says so in place and lets them try again.
 */
const TYPED_CODE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "INVALID_BACKUP_CODE",
  "INVALID_CODE",
  "INVALID_OTP",
  "OTP_EXPIRED",
]);

/** Whether the auth server turned down a code the person typed. */
export const isTypedCodeRefusal = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof error.code === "string" &&
  TYPED_CODE_REFUSAL_CODES.has(error.code);

/** The server has nothing to show for this file; retrying cannot help. */
export const isPreviewUnavailableError = (error: unknown): boolean =>
  APIError.is(error) && error.code === PREVIEW_UNAVAILABLE_ERROR_CODE;

export const isDisplayableAPIError = (error: APIError): boolean =>
  isActionAdmissionCode(error.code) ||
  (typeof error.code === "string" && isKnownErrorCode(error.code)) ||
  isAuthRefusal(error) ||
  (error.status === 402 &&
    typeof error.details?.["reason"] === "string" &&
    isUsageRejectionReason(error.details["reason"]));

export const internalToolErrorMessage = (error: APIError): string => {
  if (
    error.code ===
      RAW_INTERNAL_TOOL_ERROR_CODE.legalSourceStructuralRepairRequired &&
    typeof error.rawMessage === "string"
  ) {
    return error.rawMessage;
  }
  return error.message;
};

/** What the organization fixes in its AI settings, or null for any other
 *  failure: a refused request says so by its code, a failed chat turn by its
 *  kind. */
export const aiSettingsFailureKind = (
  error: unknown,
): AISettingsFailureKind | null => {
  const code = chatRefusal(error)?.code;
  const kind =
    AI_ERROR_KINDS.find((known) => AI_FAILURE_CODES[known] === code) ??
    (error instanceof Error
      ? aiErrorKindFromMessage(error.message)
      : undefined);
  return isFixedInAISettings(kind) ? kind : null;
};

/** The names of the matters a refusal lists in its `matters` detail. */
export const namedMatters = (
  details: Record<string, unknown> | undefined,
): string[] => {
  const matters = details?.["matters"];
  if (!Array.isArray(matters)) {
    return [];
  }
  return matters.flatMap((matter: unknown) =>
    typeof matter === "object" &&
    matter !== null &&
    "name" in matter &&
    typeof matter.name === "string"
      ? [matter.name]
      : [],
  );
};

const CREDIT_LIMIT_KEYS = {
  changed: "billing.invoices.credit.exceedsOriginalChangedLine",
  last: "billing.invoices.credit.exceedsOriginalLastLine",
} as const satisfies Record<
  v.InferOutput<typeof creditLimitSchema>["line"],
  TranslationKey
>;

/** The net amount a refused credit note could still have, when it names one. */
const creditLimitMessage = (
  details: Record<string, unknown> | undefined,
): string | undefined => {
  const limit = v.safeParse(creditLimitSchema, details?.["creditLimit"]);
  if (!limit.success) {
    return undefined;
  }
  const { line, netAmountMinor, currency } = limit.output;
  return netAmountMinor === 0
    ? translateError("billing.invoices.credit.exceedsOriginalNothingLeft")
    : getTranslator()(CREDIT_LIMIT_KEYS[line], {
        amount: formatMoneyCents({
          amountCents: netAmountMinor,
          currency,
          locale: getTranslatorLocale(),
        }),
      });
};

const playbookTypeSchema = v.object({
  current: v.string(),
  columns: v.optional(v.string()),
});

/** Why a playbook does not run in a matter, by the names of the types. */
const playbookTypeMessage = (
  code: string | undefined,
  details: Record<string, unknown> | undefined,
): string | undefined => {
  if (
    code !== "playbook_document_type_renamed" &&
    code !== "playbook_scope_unresolved"
  ) {
    return undefined;
  }
  const names = v.safeParse(playbookTypeSchema, details?.["playbookType"]);
  if (!names.success) {
    return undefined;
  }
  const { current, columns } = names.output;
  const t = getCoreTranslator();
  return columns === undefined
    ? t("errors.apiCodes.playbookScopeUnresolved", { type: current })
    : t("errors.apiCodes.playbookDocumentTypeRenamed", {
        former: columns,
        current,
      });
};

const optionsInUseSchema = v.array(
  v.object({ option: v.string(), columns: v.array(v.string()) }),
);
export type OptionInUse = v.InferOutput<typeof optionsInUseSchema>[number];

const readOptionsInUse = (
  code: string | undefined,
  details: Record<string, unknown> | undefined,
): OptionInUse[] => {
  if (code !== PROPERTY_OPTION_IN_USE_CODE) {
    return [];
  }
  const inUse = v.safeParse(optionsInUseSchema, details?.["optionsInUse"]);
  return inUse.success ? inUse.output : [];
};

/** The options a refused save of a column has to keep; none for other errors. */
export const optionsInUseOf = (error: unknown): OptionInUse[] =>
  APIError.is(error) ? readOptionsInUse(error.code, error.details) : [];

/**
 * Quoted names. A message has room for three; of the rest it says only that
 * there are more, in the word form each language needs in that place.
 */
const quotedNames = (
  names: readonly string[],
  moreKey:
    | "errors.apiCodes.propertyOptionInUseMoreColumns"
    | "errors.apiCodes.propertyOptionInUseMoreOptions",
): string => {
  const t = getCoreTranslator();
  const quoted = names.map((name) =>
    t("errors.apiCodes.propertyOptionInUseName", { name }),
  );
  const [first, second, third, ...more] = quoted;
  return first !== undefined &&
    second !== undefined &&
    third !== undefined &&
    more.length > 0
    ? t(moreKey, { first, second, third })
    : new Intl.ListFormat(getTranslatorLocale()).format(quoted);
};

/** The columns whose conditions use an option, as a message names them. */
export const columnsUsingOption = (columns: readonly string[]) =>
  ({
    columnCount: columns.length === 1 ? "one" : "other",
    columns: quotedNames(
      columns,
      "errors.apiCodes.propertyOptionInUseMoreColumns",
    ),
  }) as const;

/** Which options a column has to keep, and whose conditions use them. */
export const optionsInUseNames = (inUse: readonly OptionInUse[]) =>
  ({
    optionCount: inUse.length === 1 ? "one" : "other",
    options: quotedNames(
      inUse.map(({ option }) => option),
      "errors.apiCodes.propertyOptionInUseMoreOptions",
    ),
    ...columnsUsingOption([
      ...new Set(inUse.flatMap(({ columns }) => columns)),
    ]),
  }) as const;

const optionsInUseMessage = (
  code: string | undefined,
  details: Record<string, unknown> | undefined,
): string | undefined => {
  const inUse = readOptionsInUse(code, details);
  return inUse.length === 0
    ? undefined
    : getCoreTranslator()(
        "errors.apiCodes.propertyOptionInUse",
        optionsInUseNames(inUse),
      );
};

/** Which document type keeps a refused name as its former one. */
const formerTypeNameMessage = (
  code: string | undefined,
  details: Record<string, unknown> | undefined,
): string | undefined => {
  const type = details?.["documentTypeName"];
  return code === "document_type_former_name_taken" && typeof type === "string"
    ? getCoreTranslator()("errors.apiCodes.documentTypeFormerNameTaken", {
        type,
      })
    : undefined;
};

/** A refusal that names what stands in the way: a type, an option, a column. */
const namingRefusalMessage = (
  code: string | undefined,
  details: Record<string, unknown> | undefined,
): string | undefined =>
  playbookTypeMessage(code, details) ??
  optionsInUseMessage(code, details) ??
  formerTypeNameMessage(code, details);

type LocalizeAPIErrorInput = {
  code?: string | undefined;
  details?: Record<string, unknown> | undefined;
  status: number;
};

const localizeAPIError = ({ code, details, status }: LocalizeAPIErrorInput) => {
  const lockedMatters =
    code === CHAT_THREAD_SHARE_REFUSAL_CODE.scopeLocked
      ? namedMatters(details)
      : [];
  if (lockedMatters.length > 0) {
    return getCoreTranslator()("errors.apiCodes.chatShareScopeLockedMatters", {
      matters: lockedMatters.join(", "),
    });
  }
  if (
    code === CLAUSE_DIRECTIVES_INVALID_CODE &&
    typeof details?.["clause"] === "object" &&
    details["clause"] !== null
  ) {
    const clause = details["clause"];
    if ("slotKey" in clause && typeof clause.slotKey === "string") {
      const clauseName =
        "name" in clause && typeof clause.name === "string"
          ? clause.name
          : clause.slotKey;
      const key =
        "resolution" in clause && clause.resolution === "override"
          ? "errors.apiCodes.clauseDirectivesOverrideInvalidDetails"
          : "errors.apiCodes.clauseDirectivesInvalidDetails";
      return getCoreTranslator()(key, {
        slotName: clause.slotKey,
        clauseName,
      });
    }
  }
  if (isActionAdmissionCode(code)) {
    return translateError(ACTION_ADMISSION_ERROR_KEYS[code]);
  }
  const namingRefusal = namingRefusalMessage(code, details);
  if (namingRefusal !== undefined) {
    return namingRefusal;
  }
  const creditLimit =
    code === CREDIT_NOTE_EXCEEDS_ORIGINAL_CODE
      ? creditLimitMessage(details)
      : undefined;
  if (creditLimit !== undefined) {
    return creditLimit;
  }
  // Only a rejected request (4xx) is a validation answer. An outage that
  // carries the code must keep the unavailable/retry message.
  const issue =
    code === API_VALIDATION_ERROR_CODE && isClientErrorStatus(status)
      ? parseApiValidationIssues(details).at(0)
      : undefined;
  if (issue !== undefined) {
    return validationIssueMessage(issue);
  }
  if (
    code &&
    isKnownErrorCode(code) &&
    !(code === API_VALIDATION_ERROR_CODE && !isClientErrorStatus(status))
  ) {
    return knownErrorMessage(code);
  }
  if (
    status === 402 &&
    typeof details?.["reason"] === "string" &&
    isUsageRejectionReason(details["reason"])
  ) {
    return translateError(USAGE_REJECTION_REASON_KEYS[details["reason"]]);
  }
  return translateError(STATUS_TO_KEY[status] ?? STATUS_ERROR_KEYS.unknown);
};

/**
 * The chat refusal an error carries, directly or as a cause: the API error
 * whose (already localized) message the chat should show, or `null`.
 * HTTP refusals never expose raw diagnostics: `toAPIError` localizes their
 * status/code before this boundary. Keep all of them through SDK wrappers.
 */
export const chatRefusal = (error: unknown): APIError | null => {
  const seen = new Set<unknown>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (APIError.is(current)) {
      return current;
    }
    current = current.cause;
  }
  return null;
};
