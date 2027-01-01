import { panic, Result } from "better-result";

import type { MatterActivityFilters } from "@stll/api-contract/matter-activity";
import { sha256Base64Url as hashSha256Base64Url } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";
import { isUuid } from "@stll/uuid-codec";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditAction,
  type AuditActivityCategory,
  type AuditResourceType,
} from "@/api/lib/audit-log";
import type { TimestampIdCursorCodec } from "@/api/lib/db-pagination";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import {
  brandPersistedEntityVersionId,
  brandPersistedFieldId,
} from "@/api/lib/safe-id-boundaries";
import { TASK_LINK_AUDIT_CHANGE } from "@/api/lib/tasks/entity-link-audit";
import {
  TASK_ASSIGNEE_AUDIT_CHANGE,
  TASK_COMMENT_AUDIT_CHANGE,
} from "@/api/lib/tasks/task-change-audit";
import { isRecord } from "@/api/lib/type-guards";

export type FieldAuditResource =
  | { type: "field"; fieldId: ReturnType<typeof brandPersistedFieldId> }
  | {
      type: "cell";
      entityVersionId: ReturnType<typeof brandPersistedEntityVersionId>;
    };

const matterActivityFilterKey = ({
  action,
  actorId,
  category,
  from,
  toExclusive,
}: MatterActivityFilters): string =>
  hashSha256Base64Url(
    JSON.stringify([category, action, actorId, from, toExclusive]),
  );

export const timestampMicroseconds = (value: string): bigint | null => {
  const instant = Result.try(() => Temporal.Instant.from(value));
  if (instant.isErr()) {
    return null;
  }
  const fraction = /\.(\d+)(?=Z|[+-]\d\d:\d\d$)/iu.exec(value)?.[1] ?? "";
  if (fraction.length > 6) {
    return null;
  }
  return instant.value.epochNanoseconds / 1000n;
};

export const bindActivityCursorToFilters = <Id>({
  codec,
  filters,
}: {
  codec: TimestampIdCursorCodec<Id>;
  filters: MatterActivityFilters;
}): TimestampIdCursorCodec<Id> => {
  const filterKey = matterActivityFilterKey(filters);
  return {
    cursorValue: codec.cursorValue,
    keysetAfter: codec.keysetAfter,
    encode: (timestampValue, id) =>
      encodePaginationCursor([codec.encode(timestampValue, id), filterKey]),
    decode: (cursor) => {
      const parts = decodePaginationCursor(cursor);
      const innerCursor = parts?.at(0);
      const cursorFilterKey = parts?.at(1);
      if (
        parts?.length !== 2 ||
        typeof innerCursor !== "string" ||
        cursorFilterKey !== filterKey
      ) {
        return null;
      }
      return codec.decode(innerCursor);
    },
  };
};

export const parseFieldAuditResourceId = (
  resourceId: string,
): FieldAuditResource | null => {
  if (isUuid(resourceId)) {
    return { fieldId: brandPersistedFieldId(resourceId), type: "field" };
  }

  const parts = resourceId.split(":");
  const entityVersionId = parts.at(0);
  const propertyId = parts.at(1);
  if (
    parts.length !== 2 ||
    entityVersionId === undefined ||
    propertyId === undefined ||
    !isUuid(entityVersionId) ||
    !isUuid(propertyId)
  ) {
    return null;
  }

  return {
    entityVersionId: brandPersistedEntityVersionId(entityVersionId),
    type: "cell",
  };
};

/**
 * Where a row's target comes from, per audited resource type.
 *
 * `null` means the resource never belongs in a matter's activity: the feed
 * filters those out rather than rendering them under a catch-all label.
 */
export type ActivityTargetSource =
  | "automation"
  | "court"
  | "correspondence"
  | "documentReviewRun"
  | "entity"
  | "entityVersion"
  | "field"
  | "playbook"
  | "team"
  | "translationRun"
  | "userFile"
  | "workspace";

/**
 * Total over `AuditResourceType`: a new audited resource does not compile
 * until it is either given a named target or excluded from the feed. It
 * replaces an if-chain whose fall-through rendered every unlisted resource as
 * "automation", so each new resource type silently arrived as an unnamed
 * automation row.
 */
export const ACTIVITY_TARGET_SOURCE_BY_RESOURCE_TYPE = {
  [AUDIT_RESOURCE_TYPE.MCP_WEB_HANDOFF]: null,
  // Audited against the entity the obligation governs, so it reads as that
  // task rather than as a separate record.
  work_obligation: "entity",
  entity: "entity",
  entity_version: "entityVersion",
  field: "field",
  user_file: "userFile",
  workspace: "workspace",
  workspace_member: "team",
  workspace_contact: "team",
  case_law_matter_link: "court",
  legislation_matter_link: "court",
  case_law_decision_annotation: "court",
  statute_annotation: "court",
  // Organization-scoped, so never part of one matter's activity.
  case_law_research_column: null,
  // Reader answers follow personal sharing scope, never a matter's membership.
  case_law_reader_answer: null,
  correspondence: "correspondence",
  bilingual_translation_run: "translationRun",
  document_translation_run: "translationRun",
  document_review_run: "documentReviewRun",
  flow_run: "automation",
  playbook: "playbook",
  // Housekeeping and organization-level records: audited for compliance,
  // never part of what happened in a matter.
  agent_skill: null,
  agent_skill_comment: null,
  agent_skill_proposal: null,
  ai_memory: null,
  // A blind test belongs to its author, never to the matter's other members.
  skill_blind_test: null,
  // A conflict check names a prospective client; it stays off the matter feed.
  conflict_check: null,
  announcement: null,
  audit_log: null,
  legal_resolve: null,
  service_oauth_client: null,
  billing_code: null,
  chat_file: null,
  chat_message: null,
  chat_thread: null,
  chat_tool_execution: null,
  chat_tool_grant: null,
  chat_agent_permission: null,
  chat_browser_site_grant: null,
  chat_browser_site_note: null,
  chat_local_folder_approval: null,
  clause: null,
  clause_category: null,
  clause_template_link: null,
  clause_variant: null,
  contact: null,
  contact_directory: null,
  desktop_edit_session: null,
  // A mark follows its own sharing scope, never the matter's membership.
  document_annotation: null,
  document_type: null,
  expense: null,
  feedback_report: null,
  flow_definition: null,
  folio_collab_room: null,
  invoice: null,
  legal_list: null,
  legal_list_generation: null,
  legal_list_verification: null,
  legal_list_item: null,
  machine_api_key: null,
  personal_api_key: null,
  mcp_connection: null,
  mcp_gateway_tool: null,
  organization_access_state: null,
  organization_settings: null,
  outbound_action: null,
  property: null,
  rate_entry: null,
  rate_table: null,
  report_export: null,
  data_export: null,
  saved_search: null,
  // Personal history is never shared through a matter's activity feed.
  search_history: null,
  library_usage: null,
  library_work: null,
  library_edition: null,
  seller_profile: null,
  settlement_account: null,
  saved_time_narrative: null,
  number_series: null,
  vat_rate: null,
  signal: null,
  style_set: null,
  template: null,
  file_comparison: null,
  template_lookup_format: null,
  time_entry: null,
  time_timer: null,
  time_daily_target: null,
  usage_allocation: null,
  usage_entitlement: null,
  usage_event: null,
  usage_provider_event: null,
  view: null,
  pdf_signing_session: null,
  legal_hold: null,
  view_template: null,
} as const satisfies Record<AuditResourceType, ActivityTargetSource | null>;

/** The allow-list the feed query filters on: every resource type with a named target. */
export const FEED_ACTIVITY_RESOURCE_TYPES = Object.values(
  AUDIT_RESOURCE_TYPE,
).filter(
  (resourceType) =>
    ACTIVITY_TARGET_SOURCE_BY_RESOURCE_TYPE[resourceType] !== null,
);

const isAuditResourceType = (value: string): value is AuditResourceType =>
  value in ACTIVITY_TARGET_SOURCE_BY_RESOURCE_TYPE;

/**
 * The row's target source. A miss means a row the allow-list should have
 * filtered reached the projection, which is a bug rather than a row to label
 * generically.
 */
export const activityTargetSource = (
  resourceType: string,
): ActivityTargetSource => {
  const source = isAuditResourceType(resourceType)
    ? ACTIVITY_TARGET_SOURCE_BY_RESOURCE_TYPE[resourceType]
    : null;
  if (source === null) {
    return panic(`Activity row has no target source: ${resourceType}`);
  }
  return source;
};

/** The actions the feed narrates; the rest are access records, not activity. */
export type VisibleActivityAction =
  | typeof AUDIT_ACTION.CANCEL
  | typeof AUDIT_ACTION.CREATE
  | typeof AUDIT_ACTION.DELETE
  | typeof AUDIT_ACTION.EXECUTE
  | typeof AUDIT_ACTION.REVIEW
  | typeof AUDIT_ACTION.UPDATE;

/** Total over `AuditAction`, so a new action must be narrated or excluded. */
export const VISIBLE_ACTIVITY_ACTION_BY_ACTION = {
  [AUDIT_ACTION.MCP_WEB_HANDOFF_CONFIRMATION_SHOWN]: null,
  [AUDIT_ACTION.MCP_WEB_HANDOFF_ISSUED]: null,
  [AUDIT_ACTION.MCP_WEB_HANDOFF_REDEEMED]: null,
  [AUDIT_ACTION.MCP_WEB_HANDOFF_REFUSED]: null,
  access: null,
  [AUDIT_ACTION.SYNTHETIC_SESSION_MINTED]: null,
  [AUDIT_ACTION.LEGAL_HOLD_PLACED]: null,
  [AUDIT_ACTION.LEGAL_HOLD_RELEASED]: null,
  [AUDIT_ACTION.TWO_FACTOR_ACCESS_REFUSED]: null,
  [AUDIT_ACTION.TWO_FACTOR_RESET]: null,
  [AUDIT_ACTION.AUTO_CONNECT_ISSUER_TRUSTED]: null,
  [AUDIT_ACTION.AUTO_CONNECT_ISSUER_REMOVED]: null,
  [AUDIT_ACTION.AUTO_CONNECT_TOKEN_ISSUED]: null,
  [AUDIT_ACTION.AUTO_CONNECT_ACCOUNT_CREATED]: null,
  [AUDIT_ACTION.AUTO_CONNECT_MEMBER_ACTIVATED]: null,
  [AUDIT_ACTION.AI_CLIENT_POLICY_CHANGED]: null,
  [AUDIT_ACTION.AI_CLIENT_MEMBER_ACCESS_CHANGED]: null,
  [AUDIT_ACTION.AI_CLIENT_ACCESS_REFUSED]: null,
  [AUDIT_ACTION.LOCAL_RUN_NETWORK_POLICY_REFUSED]: null,
  cancel: AUDIT_ACTION.CANCEL,
  create: AUDIT_ACTION.CREATE,
  delete: AUDIT_ACTION.DELETE,
  download: null,
  execute: AUDIT_ACTION.EXECUTE,
  review: AUDIT_ACTION.REVIEW,
  update: AUDIT_ACTION.UPDATE,
} as const satisfies Record<AuditAction, VisibleActivityAction | null>;

export const VISIBLE_ACTIVITY_ACTIONS = Object.values(
  VISIBLE_ACTIVITY_ACTION_BY_ACTION,
).filter((action): action is VisibleActivityAction => action !== null);

export type LegacyActivityCategory =
  | "automation"
  | "court"
  | "correspondence"
  | "documents"
  | "matter"
  | "tasks"
  | "team";

export const legacyActivityCategory = (
  resourceType: string,
  kind: string | null,
  workspaceTeamEvent: boolean,
): LegacyActivityCategory => {
  if (
    kind === "task" &&
    (resourceType === AUDIT_RESOURCE_TYPE.ENTITY ||
      resourceType === AUDIT_RESOURCE_TYPE.ENTITY_VERSION ||
      resourceType === AUDIT_RESOURCE_TYPE.FIELD)
  ) {
    return "tasks";
  }
  if (
    resourceType === AUDIT_RESOURCE_TYPE.ENTITY ||
    resourceType === AUDIT_RESOURCE_TYPE.ENTITY_VERSION ||
    resourceType === AUDIT_RESOURCE_TYPE.FIELD ||
    resourceType === AUDIT_RESOURCE_TYPE.USER_FILE
  ) {
    return "documents";
  }
  if (
    resourceType === AUDIT_RESOURCE_TYPE.WORKSPACE_MEMBER ||
    resourceType === AUDIT_RESOURCE_TYPE.WORKSPACE_CONTACT
  ) {
    return "team";
  }
  if (resourceType === AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK) {
    return "court";
  }
  if (resourceType === AUDIT_RESOURCE_TYPE.CORRESPONDENCE) {
    return "correspondence";
  }
  if (resourceType === AUDIT_RESOURCE_TYPE.WORKSPACE) {
    return workspaceTeamEvent ? "team" : "matter";
  }
  return "automation";
};

type ResolveActivityCategoryOptions = {
  kind: string | null;
  persistedCategory: AuditActivityCategory | null;
  resourceType: string;
  workspaceTeamEvent: boolean;
};

export const resolveActivityCategory = ({
  kind,
  persistedCategory,
  resourceType,
  workspaceTeamEvent,
}: ResolveActivityCategoryOptions): LegacyActivityCategory => {
  const derivedCategory = legacyActivityCategory(
    resourceType,
    kind,
    workspaceTeamEvent,
  );
  if (derivedCategory === "tasks") {
    return derivedCategory;
  }
  if (persistedCategory && persistedCategory !== "other") {
    return persistedCategory;
  }
  return derivedCategory;
};

type ResolveActivityRunIdOptions = {
  resourceId: string;
  resourceType: string;
  runId: string | null;
};

export const resolveActivityRunId = ({
  resourceId,
  resourceType,
  runId,
}: ResolveActivityRunIdOptions): string | null =>
  runId ?? (resourceType === AUDIT_RESOURCE_TYPE.FLOW_RUN ? resourceId : null);

/**
 * What a row is about when its target alone would mislead: deleting a version
 * is not deleting the document, and linking to a task is not a field update.
 */
export type ActivityDetail =
  | { type: "none" }
  | { change: "added" | "deleted"; type: "version"; versionNumber: number }
  | {
      change: "added" | "removed";
      /** Null once the linked item is gone or the row never recorded it. */
      linkedName: string | null;
      type: "taskLink";
    }
  | {
      change: "added" | "removed";
      /** Null when the row never recorded the person or they are unknown. */
      personName: string | null;
      type: "assignee";
    }
  | { change: "added" | "deleted" | "edited"; type: "comment" };

const auditedVersionNumber = (
  snapshot: unknown,
  side: "new" | "old",
): number | null => {
  const version = isRecord(snapshot) ? snapshot[side] : null;
  const versionNumber = isRecord(version) ? version["versionNumber"] : null;
  return typeof versionNumber === "number" ? versionNumber : null;
};

type ResolveActivityDetailOptions = {
  changes: Record<string, unknown> | null;
  metadataChange: string | null;
  linkedName: string | null;
  personName: string | null;
  resourceType: string;
};

export const resolveActivityDetail = ({
  changes,
  metadataChange,
  linkedName,
  personName,
  resourceType,
}: ResolveActivityDetailOptions): ActivityDetail => {
  if (resourceType === AUDIT_RESOURCE_TYPE.ENTITY_VERSION) {
    const added = auditedVersionNumber(changes?.["created"], "new");
    if (added !== null) {
      return { change: "added", type: "version", versionNumber: added };
    }
    const deleted = auditedVersionNumber(changes?.["deleted"], "old");
    return deleted === null
      ? { type: "none" }
      : { change: "deleted", type: "version", versionNumber: deleted };
  }
  if (resourceType !== AUDIT_RESOURCE_TYPE.ENTITY || metadataChange === null) {
    return { type: "none" };
  }
  switch (metadataChange) {
    case TASK_LINK_AUDIT_CHANGE.ADDED:
      return { change: "added", linkedName, type: "taskLink" };
    case TASK_LINK_AUDIT_CHANGE.REMOVED:
      return { change: "removed", linkedName, type: "taskLink" };
    case TASK_ASSIGNEE_AUDIT_CHANGE.ADDED:
      return { change: "added", personName, type: "assignee" };
    case TASK_ASSIGNEE_AUDIT_CHANGE.REMOVED:
      return { change: "removed", personName, type: "assignee" };
    case TASK_COMMENT_AUDIT_CHANGE.ADDED:
      return { change: "added", type: "comment" };
    case TASK_COMMENT_AUDIT_CHANGE.EDITED:
      return { change: "edited", type: "comment" };
    case TASK_COMMENT_AUDIT_CHANGE.DELETED:
      return { change: "deleted", type: "comment" };
    default:
      // Any other change is told by the fields it touched.
      return { type: "none" };
  }
};

/**
 * Whom an assignee row is about. An assignment ended with a membership names
 * the person only among its changes.
 */
export const activityAssigneeUserId = ({
  assigneeUserId,
  changes,
}: {
  assigneeUserId: string | null;
  changes: Record<string, unknown> | null;
}): string | null => {
  if (assigneeUserId !== null) {
    return assigneeUserId;
  }
  const diff = changes?.["assigneeUserId"];
  const previous = isRecord(diff) ? diff["old"] : null;
  return typeof previous === "string" ? previous : null;
};

/** The item on the far end of a task link row; the row's own target is the task. */
export const activityLinkedEntityId = ({
  linkSourceId,
  linkTargetId,
  resourceId,
}: {
  linkSourceId: string | null;
  linkTargetId: string | null;
  resourceId: string;
}): string | null =>
  [linkSourceId, linkTargetId].find(
    (id) => id !== null && id !== resourceId && isUuid(id),
  ) ?? null;

/** The row's detail in plain words, for the export's fixed English columns. */
export const activityDetailText = (detail: ActivityDetail): string => {
  switch (detail.type) {
    case "none":
      return "";
    case "version":
      return `${detail.change} version ${detail.versionNumber}`;
    case "taskLink":
      return [
        detail.change === "added" ? "linked" : "unlinked",
        detail.linkedName,
      ]
        .filter((part) => part !== null)
        .join(" ");
    case "assignee":
      return [
        detail.change === "added" ? "assigned" : "unassigned",
        detail.personName,
      ]
        .filter((part) => part !== null)
        .join(" ");
    case "comment":
      return `${detail.change} comment`;
    default: {
      detail satisfies never;
      return panic("Unhandled activity detail");
    }
  }
};

type ResolveActivityActionOptions<TAction extends AuditAction> = {
  action: TAction;
  relationshipChange: "add" | "remove" | null;
};

export const resolveActivityAction = <TAction extends AuditAction>({
  action,
  relationshipChange,
}: ResolveActivityActionOptions<TAction>): TAction | "add" | "remove" =>
  relationshipChange ?? action;
