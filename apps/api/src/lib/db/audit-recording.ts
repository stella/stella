import { panic } from "better-result";
import { getColumns, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type {
  AnyPgColumn,
  PgAsyncDatabase,
  PgQueryResultHKT,
} from "drizzle-orm/pg-core";

import type { LegalListItemOperation } from "@stll/api-contract/audit-log";

import type {
  AUDIT_ACTIVITY_CATEGORIES,
  SearchHistoryKind,
} from "@/api/db/schema";
import { accountAuditLogs, auditLogs } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { insertInChunks } from "@/api/lib/db/bulk-write";
import { executedRows } from "@/api/lib/db/executed-rows";
import { recordContentDeliveryReceipt } from "@/api/lib/files/content-delivery";

import {
  auditChangesForResource,
  auditMetadataForResource,
} from "../audit-log-details";
import type {
  ChatAuditChanges,
  ChatAuditResourceType,
  GeneralAuditResourceType,
  ListItemAuditResourceType,
  UnnamedOperationAuditResourceType,
} from "../audit-log-details";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "../audit-log.constants";
import type {
  AccountAuditEventType,
  AuditAction,
  AuditResourceType,
} from "../audit-log.constants";

type MaybePromise<T> = T | Promise<T>;

export { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "../audit-log.constants";
export type { AuditAction, AuditResourceType } from "../audit-log.constants";
export type {
  GeneralAuditResourceType,
  UnnamedOperationAuditResourceType,
} from "../audit-log-details";

export const ORGANIZATION_AUDIT_LOG_RESOURCE_ID = "organization-logs";
/** The directory itself, for events about the whole contact set (exports). */
export const CONTACT_DIRECTORY_AUDIT_RESOURCE_ID = "contact-directory";

// Generic field-diff shape. Every existing audit payload in the
// codebase is `{ [field]: { old, new } }` — see entities/move.ts,
// properties/update-by-id.ts, etc. Codifying it here gives audit
// rows a documented contract without forcing per-event schemas.
export type FieldDiffs = Record<string, { old: unknown; new: unknown }>;

type AuditMetadata = Record<string, unknown>;

export type AuditActivityCategory = (typeof AUDIT_ACTIVITY_CATEGORIES)[number];

/**
 * What a user's dispatched work started from. `chat_queue`: the server sent
 * a message the user queued, as the user. `chat_turn_handover`: the server
 * continued the user's chat turn after the task running it stopped, as the
 * user. `chat_limit_resume`: the server sent the message of the user's chat
 * turn a usage limit stopped again, once the limit reset, as the user asked.
 */
export type UserDispatchSource =
  | "chat"
  | "chat_queue"
  | "chat_turn_handover"
  | "chat_limit_resume"
  | "action"
  | "api";

export type AuditExecutionContext = {
  performer:
    | { type: "user"; id: SafeId<"user"> }
    | { type: "agent" | "service"; id: string; name: string | null };
  trigger:
    | { type: "direct"; source?: "mcp" }
    | {
        type: "user_dispatch";
        userId: SafeId<"user">;
        source: UserDispatchSource;
        sourceId?: string;
      }
    | {
        type: "agent_delegation";
        agentId: string;
        rootUserId: SafeId<"user">;
      }
    | {
        type: "schedule" | "credential";
        ownerUserId: SafeId<"user">;
        source?: string;
        sourceId?: string;
      }
    | {
        type: "webhook";
        ownerUserId?: SafeId<"user">;
        source?: string;
        sourceId?: string;
      }
    | { type: "system"; source?: string; sourceId?: string };
  runId?: string;
  approval?:
    | {
        status: "not_required";
        /** Why a call its member decides on ran unasked. */
        reason?: "full_auto";
      }
    | { status: "pending" }
    | {
        status: "approved" | "rejected";
        userId: SafeId<"user">;
        /** The request the member answered, in the run `runId`. */
        requestId?: string;
      };
};

type AuditEventFields = {
  action: AuditAction;
  resourceId: string;
  // Merged onto the base request metadata (IP, UA, forwardedFor).
  // Use for non-diff context (download s3Key, fileName, etc.).
  metadata?: AuditMetadata;
  // Overrides the recorder's bound workspaceId. Required when the
  // handler is root-scoped (no ctx.workspaceId) or operates on a
  // workspace other than ctx.workspaceId.
  workspaceId?: SafeId<"workspace"> | null;
};

// Requiring rollback keeps a database handle from standing in for a transaction.
type AuditTransaction = Pick<
  PgAsyncDatabase<PgQueryResultHKT>,
  "insert" | "select"
> &
  Pick<Transaction, "rollback">;

/** Chat entries carry only the change fields their resource type lists. */
type ChatAuditEvent = {
  [T in ChatAuditResourceType]: AuditEventFields & {
    resourceType: T;
    changes?: ChatAuditChanges[T] | null;
  };
}[ChatAuditResourceType];

/** The history of a list item names each change by its operation. */
type LegalListItemAuditEvent = Omit<AuditEventFields, "metadata"> & {
  resourceType: ListItemAuditResourceType;
  metadata: AuditMetadata & { operation: LegalListItemOperation };
  changes?: FieldDiffs | null;
};

export type AuditEvent =
  | ChatAuditEvent
  | LegalListItemAuditEvent
  | (AuditEventFields & {
      resourceType: GeneralAuditResourceType;
      changes?: FieldDiffs | null;
    })
  // Any resource without a change payload, for helpers that take the
  // resource type as a parameter.
  | (AuditEventFields & {
      resourceType: UnnamedOperationAuditResourceType;
      changes?: null;
    });

export type AuditRecorder = (
  tx: AuditTransaction,
  event: AuditEvent | AuditEvent[],
) => MaybePromise<void>;

export type AsyncAuditRecorder = (
  ...args: Parameters<AuditRecorder>
) => Promise<void>;

const HISTORY_AUDIT_KINDS = {
  // A free-text search does not identify one of the document kinds.
  search: null,
  decision: "case_law",
  statute: "statute",
} as const satisfies Record<SearchHistoryKind, "case_law" | "statute" | null>;

type SearchHistoryAuditOptions = {
  resourceId: string;
  operation: "record" | "import" | "delete" | "clear" | "account-deletion";
  entryCount: number;
  kinds: readonly SearchHistoryKind[];
};

/** Only mutation metadata crosses the audit boundary; history content stays private. */
export const searchHistoryAuditEvent = ({
  resourceId,
  operation,
  entryCount,
  kinds,
}: SearchHistoryAuditOptions) =>
  ({
    action:
      operation === "record" || operation === "import"
        ? AUDIT_ACTION.UPDATE
        : AUDIT_ACTION.DELETE,
    resourceType: AUDIT_RESOURCE_TYPE.SEARCH_HISTORY,
    resourceId,
    metadata: {
      operation,
      entryCount,
      kinds: kinds.flatMap((kind) => {
        const auditKind = HISTORY_AUDIT_KINDS[kind];
        return auditKind === null ? [] : [auditKind];
      }),
    },
  }) as const satisfies AuditEvent;

type LibraryUsageAuditOptions = {
  resourceId: string;
  useCount: number;
};

/** Account erasure of one organization's library uses: a count, never which items or what was used. */
export const libraryUsageAuditEvent = ({
  resourceId,
  useCount,
}: LibraryUsageAuditOptions) =>
  ({
    action: AUDIT_ACTION.DELETE,
    resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_USAGE,
    resourceId,
    metadata: { operation: "account-deletion", useCount },
  }) as const satisfies AuditEvent;

const executionColumns = (
  execution: AuditExecutionContext | undefined,
  accountableUserId: string,
) => {
  const performer = execution?.performer ?? {
    type: "user" as const,
    id: accountableUserId,
  };
  const trigger = execution?.trigger ?? { type: "direct" as const };
  const approval = execution?.approval ?? { status: "not_required" as const };

  const triggerUserId = (() => {
    switch (trigger.type) {
      case "user_dispatch":
        return trigger.userId;
      case "agent_delegation":
        return trigger.rootUserId;
      case "schedule":
      case "credential":
        return trigger.ownerUserId;
      case "webhook":
        return trigger.ownerUserId ?? null;
      case "direct":
      case "system":
        return null;
      default: {
        trigger satisfies never;
        return panic(`Unhandled trigger: ${String(trigger)}`);
      }
    }
  })();

  const triggerSource = (() => {
    switch (trigger.type) {
      case "user_dispatch":
        return trigger.source;
      case "schedule":
      case "webhook":
      case "credential":
      case "system":
        return trigger.source ?? null;
      case "agent_delegation":
        return trigger.agentId;
      case "direct":
        return trigger.source ?? null;
      default: {
        trigger satisfies never;
        return panic(`Unhandled trigger: ${String(trigger)}`);
      }
    }
  })();

  return {
    performerType: performer.type,
    performerId: performer.id,
    performerName: performer.type === "user" ? null : performer.name,
    triggerType: trigger.type,
    triggerUserId,
    triggerSource,
    triggerSourceId: "sourceId" in trigger ? (trigger.sourceId ?? null) : null,
    runId: execution?.runId ?? null,
    approvalStatus: approval.status,
    approvedByUserId:
      approval.status === "approved" || approval.status === "rejected"
        ? approval.userId
        : null,
  };
};

/** What the row's own columns do not say of how the call was approved. */
const approvalMetadata = ({
  approval,
}: AuditExecutionContext): AuditMetadata | null => {
  switch (approval?.status) {
    case "approved":
    case "rejected":
      return approval.requestId === undefined
        ? null
        : { runCallApproval: { requestId: approval.requestId } };
    case "not_required":
      return approval.reason === undefined
        ? null
        : { runCallApproval: { reason: approval.reason } };
    case "pending":
    case undefined:
      return null;
    default:
      approval satisfies never;
      return panic("Unhandled audit approval");
  }
};

/** An event's change payload read as plain field diffs, whatever its resource. */
export const auditEventChanges = (
  event: AuditEvent,
): FieldDiffs | null | undefined => event.changes;

const entityActivityCategory = (event: AuditEvent): AuditActivityCategory => {
  const createdEntity = auditEventChanges(event)?.["created"]?.new;
  const createdKind =
    typeof createdEntity === "object" &&
    createdEntity !== null &&
    "kind" in createdEntity
      ? createdEntity.kind
      : null;
  const deletedEntity = auditEventChanges(event)?.["deleted"]?.old;
  const deletedKind =
    typeof deletedEntity === "object" &&
    deletedEntity !== null &&
    "kind" in deletedEntity
      ? deletedEntity.kind
      : null;
  return event.metadata?.["kind"] === "task" ||
    createdKind === "task" ||
    deletedKind === "task"
    ? "tasks"
    : "documents";
};

const taskOrDocumentActivityCategory = (
  event: AuditEvent,
): AuditActivityCategory =>
  event.metadata?.["kind"] === "task" ? "tasks" : "documents";

const playbookActivityCategory = (event: AuditEvent): AuditActivityCategory =>
  event.action === AUDIT_ACTION.EXECUTE ? "automation" : "other";

const workspaceActivityCategory = (event: AuditEvent): AuditActivityCategory =>
  auditEventChanges(event)?.["membersAdded"] !== undefined ||
  auditEventChanges(event)?.["membersRemoved"] !== undefined
    ? "team"
    : "matter";

type AuditActivityCategoryResolver =
  AuditActivityCategory | ((event: AuditEvent) => AuditActivityCategory);

const AUDIT_ACTIVITY_CATEGORY_BY_RESOURCE_TYPE = {
  legal_hold: "matter",
  service_oauth_client: "team",
  legal_resolve: "court",
  entity: entityActivityCategory,
  field: taskOrDocumentActivityCategory,
  entity_version: taskOrDocumentActivityCategory,
  work_obligation: "tasks",
  user_file: "documents",
  workspace_member: "team",
  workspace_contact: "team",
  case_law_matter_link: "court",
  legislation_matter_link: "court",
  case_law_decision_annotation: "court",
  statute_annotation: "court",
  case_law_research_column: "court",
  case_law_reader_answer: "court",
  correspondence: "correspondence",
  bilingual_translation_run: "automation",
  document_translation_run: "automation",
  document_review_run: "documents",
  legal_list_verification: "documents",
  flow_run: "automation",
  playbook: playbookActivityCategory,
  workspace: workspaceActivityCategory,
  audit_log: "other",
  agent_skill: "other",
  agent_skill_comment: "other",
  agent_skill_proposal: "other",
  skill_blind_test: "other",
  ai_memory: "other",
  conflict_check: "other",
  announcement: "other",
  billing_code: "other",
  chat_file: "other",
  chat_message: "other",
  chat_thread: "other",
  chat_tool_execution: "other",
  chat_tool_grant: "other",
  chat_agent_permission: "other",
  chat_browser_site_grant: "other",
  chat_browser_site_note: "other",
  chat_local_folder_approval: "other",
  clause: "other",
  clause_category: "other",
  clause_template_link: "other",
  clause_variant: "other",
  contact: "other",
  contact_directory: "other",
  document_annotation: "documents",
  document_type: "other",
  file_comparison: "documents",
  usage_allocation: "other",
  usage_entitlement: "other",
  usage_event: "other",
  usage_provider_event: "other",
  desktop_edit_session: "other",
  pdf_signing_session: "other",
  expense: "other",
  feedback_report: "other",
  flow_definition: "other",
  folio_collab_room: "other",
  signal: "other",
  invoice: "other",
  personal_api_key: "other",
  machine_api_key: "other",
  legal_list: "other",
  legal_list_generation: "other",
  legal_list_item: "other",
  mcp_connection: "other",
  mcp_gateway_tool: "other",
  mcp_web_handoff: "other",
  organization_access_state: "other",
  organization_settings: "other",
  outbound_action: "other",
  property: "other",
  rate_entry: "other",
  report_export: "other",
  data_export: "other",
  rate_table: "other",
  saved_search: "other",
  search_history: "other",
  library_usage: "other",
  seller_profile: "other",
  settlement_account: "other",
  saved_time_narrative: "other",
  number_series: "other",
  vat_rate: "other",
  style_set: "other",
  template: "other",
  library_work: "other",
  library_edition: "other",
  template_lookup_format: "other",
  time_entry: "other",
  time_timer: "other",
  time_daily_target: "other",
  view: "other",
  view_template: "other",
} as const satisfies Record<AuditResourceType, AuditActivityCategoryResolver>;

const activityCategoryForEvent = (event: AuditEvent): AuditActivityCategory => {
  const resolver = AUDIT_ACTIVITY_CATEGORY_BY_RESOURCE_TYPE[event.resourceType];
  return typeof resolver === "function" ? resolver(event) : resolver;
};

const runIdForEvent = (
  event: AuditEvent,
  execution: ReturnType<typeof executionColumns>,
): string | null =>
  execution.runId ??
  (event.resourceType === AUDIT_RESOURCE_TYPE.FLOW_RUN
    ? event.resourceId
    : null);

/**
 * Write one recorder call's rows. Chunking is a bind-parameter detail, not a
 * change of meaning: the caller's `groupId` spans every batch, so a call is one
 * audit group however many statements it takes. Every array caller goes through
 * here, so no call site has to remember the cap — an audit row spends more than
 * a dozen parameters and a recorder can be handed an array with no natural
 * upper bound (a folder-tree upload commits up to `LIMITS.entitiesCount`
 * creations in one transaction).
 */
const insertAuditRows = async (
  tx: AuditTransaction,
  rows: readonly (typeof auditLogs.$inferInsert)[],
): Promise<void> => {
  await insertInChunks(rows, (batch) => tx.insert(auditLogs).values(batch));
  if (
    rows.some(
      ({ action }) =>
        action === AUDIT_ACTION.ACCESS || action === AUDIT_ACTION.DOWNLOAD,
    )
  ) {
    recordContentDeliveryReceipt();
  }
};

type BackgroundAuditRecorderBindings = {
  account?: never;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace"> | null;
  userId: string;
  execution: AuditExecutionContext;
};

export type BackgroundAuditGroup = {
  bindings: BackgroundAuditRecorderBindings;
  events: AuditEvent[];
};

type RecordAuditGroupsOptions = {
  tx: AuditTransaction;
  groups: readonly BackgroundAuditGroup[];
  requestMetadata?: AuditMetadata;
  recordAuditEvent?: AuditRecorder | undefined;
};

type AuditRowsOptions = {
  groups: RecordAuditGroupsOptions["groups"];
  requestMetadata: AuditMetadata | undefined;
};

const auditRowsOf = ({ groups, requestMetadata }: AuditRowsOptions) =>
  groups.flatMap(({ bindings, events }) => {
    const groupId = Bun.randomUUIDv7();
    const execution = executionColumns(bindings.execution, bindings.userId);
    const approval = approvalMetadata(bindings.execution);
    return events.map((event) => ({
      action: event.action,
      changes: auditChangesForResource(event.resourceType, event.changes),
      metadata:
        requestMetadata === undefined && approval === null
          ? (auditMetadataForResource(event.resourceType, event.metadata) ??
            null)
          : {
              ...requestMetadata,
              ...auditMetadataForResource(event.resourceType, event.metadata),
              ...approval,
            },
      organizationId: bindings.organizationId,
      resourceId: event.resourceId,
      resourceType: event.resourceType,
      userId: bindings.userId,
      workspaceId:
        event.workspaceId === undefined
          ? bindings.workspaceId
          : event.workspaceId,
      ...execution,
      activityCategory: activityCategoryForEvent(event),
      groupId,
      runId: runIdForEvent(event, execution),
    }));
  });

/** Retain request metadata when supplied; otherwise keep each tenant group's provenance. */
export const recordAuditGroups = async ({
  tx,
  groups,
  requestMetadata,
  recordAuditEvent,
}: RecordAuditGroupsOptions): Promise<void> => {
  if (recordAuditEvent) {
    await recordAuditEvent(
      tx,
      groups.flatMap(({ events }) => events),
    );
    return;
  }
  const rows = auditRowsOf({ groups, requestMetadata });
  if (rows.length === 0) {
    return;
  }
  await insertAuditRows(tx, rows);
};

type RecordGatedAuditEventOptions = {
  tx: Pick<Transaction, "execute" | "rollback">;
  gate: SQL;
  bindings: BackgroundAuditRecorderBindings;
  event: AuditEvent;
  requestMetadata: AuditMetadata;
};

/** The authorization predicate and audit insert are one statement; a denied delivery records nothing. */
export const recordGatedAuditEvent = async ({
  tx,
  gate,
  bindings,
  event,
  requestMetadata,
}: RecordGatedAuditEventOptions): Promise<boolean> => {
  const built = auditRowsOf({
    groups: [{ bindings, events: [event] }],
    requestMetadata,
  }).at(0);
  if (built === undefined) {
    return panic("A single audit event produced no row");
  }
  const row = { id: createSafeId<"auditLog">(), ...built };
  const columns: Readonly<Record<string, AnyPgColumn>> = getColumns(auditLogs);
  const fields = Object.entries(row).map(([name, value]) => {
    const column = columns[name];
    if (column === undefined) {
      return panic("Audit row contains an unknown column");
    }
    return { column, value };
  });
  const result = await tx.execute(
    sql`INSERT INTO ${auditLogs} (${sql.join(
      fields.map(({ column }) => sql.identifier(column.name)),
      sql`, `,
    )}) SELECT ${sql.join(
      fields.map(({ column, value }) => sql.param(value, column)),
      sql`, `,
    )} WHERE ${gate} RETURNING ${auditLogs.id}`,
  );
  const inserted = executedRows(result);
  if (inserted.length > 1) {
    return panic("A single gated audit event inserted multiple rows");
  }
  if (inserted.length === 0) {
    return false;
  }
  if (
    event.action === AUDIT_ACTION.ACCESS ||
    event.action === AUDIT_ACTION.DOWNLOAD
  ) {
    recordContentDeliveryReceipt();
  }
  return true;
};

/**
 * Audit recorder for background jobs (BullMQ workers) that run without an HTTP
 * request. Uses the same insertion owner as the HTTP recorder, but with no
 * request-derived metadata (IP, UA, forwarded-for) since there is no request.
 */
const createOrganizationBackgroundAuditRecorder =
  (bindings: BackgroundAuditRecorderBindings): AsyncAuditRecorder =>
  async (tx, event) => {
    await recordAuditGroups({
      tx,
      groups: [{ bindings, events: Array.isArray(event) ? event : [event] }],
    });
  };

export type AccountAuditEvent = {
  type: AccountAuditEventType;
  resourceId: string;
};

export type AccountAuditRecorder = (
  tx: AuditTransaction,
  event: AccountAuditEvent | AccountAuditEvent[],
) => Promise<void>;

export type AccountAuditBindings = {
  account: { userId: SafeId<"user"> };
  organizationId?: never;
  workspaceId?: never;
  userId?: never;
  execution?: never;
};

const ACCOUNT_EXPORT_DOWNLOADED_EVENT_TYPE =
  "account.data_export.downloaded" satisfies AccountAuditEventType;

export const createAccountRecorder =
  (
    { account: { userId } }: AccountAuditBindings,
    requestMetadata: typeof accountAuditLogs.$inferInsert.requestMetadata,
  ): AccountAuditRecorder =>
  async (tx, event) => {
    const events = Array.isArray(event) ? event : [event];
    const groupId = Bun.randomUUIDv7();
    await insertInChunks(events, (batch) =>
      tx.insert(accountAuditLogs).values(
        batch.map(({ type, resourceId }) => ({
          id: Bun.randomUUIDv7(),
          userId,
          eventType: type,
          resourceId,
          requestMetadata,
          groupId,
        })),
      ),
    );
    if (
      events.some(({ type }) => type === ACCOUNT_EXPORT_DOWNLOADED_EVENT_TYPE)
    ) {
      recordContentDeliveryReceipt();
    }
  };

export function createBackgroundAuditRecorder(
  bindings: AccountAuditBindings,
): AccountAuditRecorder;
export function createBackgroundAuditRecorder(
  bindings: BackgroundAuditRecorderBindings,
): AsyncAuditRecorder;
export function createBackgroundAuditRecorder(
  bindings: BackgroundAuditRecorderBindings | AccountAuditBindings,
): AsyncAuditRecorder | AccountAuditRecorder {
  if (bindings.account !== undefined) {
    return createAccountRecorder(bindings, null);
  }
  return createOrganizationBackgroundAuditRecorder(bindings);
}
