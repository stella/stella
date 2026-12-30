import { panic, Result } from "better-result";
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import {
  alias,
  type PgAsyncDatabase,
  type PgQueryResultHKT,
} from "drizzle-orm/pg-core";

import { isEntityKind } from "@stll/api-contract";
import type {
  MatterActivityAction,
  MatterActivityCategory,
  MatterActivityFilters,
} from "@stll/api-contract/matter-activity";
import { ownEntry } from "@stll/api-contract/own-key";
import { isUuid } from "@stll/uuid-codec";

import { member } from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import type { Transaction } from "@/api/db/root";
import type { SafeDbError } from "@/api/db/safe-db-types";
import {
  auditLogs,
  auditRelationshipChangeSql,
  contacts,
  correspondenceCoverings,
  documentReviewRuns,
  entities,
  entityVersions,
  fields,
  flowRuns,
  legislationDocuments,
  legislationMatterLinks,
  playbookDefinitions,
} from "@/api/db/schema";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  auditReadActivityActionSql,
  auditReadChangesSql,
  newestAuditRows,
} from "@/api/lib/audit-log-details";
import type { AuditReadContext } from "@/api/lib/audit-log-details";
import type { SafeId } from "@/api/lib/branded-types";
import type { ReadLinkedDecisionNames } from "@/api/lib/case-law/linked-decision-names";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { indexWalk, readInIndexOrder } from "@/api/lib/db/index-order-read";
import { boundedReadLimit, readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { createCursorPage } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import {
  brandPersistedAuditLogId,
  brandPersistedCaseLawDecisionId,
  brandPersistedDocumentReviewRunId,
  brandPersistedEntityId,
  brandPersistedEntityVersionId,
  brandPersistedFlowRunId,
  brandPersistedLegislationDocumentId,
  brandPersistedLegislationMatterLinkId,
  brandPersistedPlaybookDefinitionId,
} from "@/api/lib/safe-id-boundaries";
import { TASK_ASSIGNEE_AUDIT_CHANGE } from "@/api/lib/tasks/task-change-audit";
import { readAuthorIdentities } from "@/api/lib/workspaces/author-identities";

import {
  activityAssigneeUserId,
  type ActivityDetail,
  activityLinkedEntityId,
  activityTargetSource,
  bindActivityCursorToFilters,
  parseFieldAuditResourceId,
  resolveActivityAction,
  resolveActivityCategory,
  resolveActivityDetail,
  resolveActivityRunId,
  timestampMicroseconds,
  type VisibleActivityAction,
} from "./read-overview-activity.logic";
import { visibleActivityCondition } from "./read-overview-activity.visibility";

const DECISION_NAMES_UNREAD = failureSink({
  event: "workspaces.activity.decision_names_unread",
  expected: [],
});

const versionSnapshotAuditLogs = alias(
  auditLogs,
  "version_snapshot_audit_logs",
);
const entitySnapshotAuditLogs = alias(auditLogs, "entity_snapshot_audit_logs");
const contactSnapshotAuditLogs = alias(
  auditLogs,
  "contact_snapshot_audit_logs",
);

type ActivityCategory = Exclude<MatterActivityCategory, "all">;

const ENTITY_ACTIVITY_RESOURCE_TYPES = [
  AUDIT_RESOURCE_TYPE.ENTITY,
  AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
  AUDIT_RESOURCE_TYPE.FIELD,
] as const;

export type ActivityChangedField =
  | "assignee"
  | "dueDate"
  | "name"
  | "parentFolder"
  | "priority"
  | "property"
  | "schedule"
  | "sortOrder"
  | "status"
  | "type";

const TASK_ACTIVITY_FIELD_MAP = {
  agendaKind: "schedule",
  allDay: "schedule",
  assigneeUserId: "assignee",
  attendees: "schedule",
  availability: "schedule",
  dueDate: "dueDate",
  endAt: "schedule",
  listItemType: "type",
  location: "schedule",
  name: "name",
  occurredAt: "schedule",
  onlineMeetingUrl: "schedule",
  organizer: "schedule",
  priority: "priority",
  recurrence: "schedule",
  remindAt: "schedule",
  sensitivity: "schedule",
  sortOrder: "sortOrder",
  startAt: "schedule",
  status: "status",
  timeZone: "schedule",
} as const satisfies Record<string, ActivityChangedField>;

const WORK_OBLIGATION_ACTIVITY_FIELD_MAP = {
  hardDeadlineDate: "dueDate",
  ownerUserId: "assignee",
  status: "status",
  type: "type",
  workingTargetDate: "dueDate",
} as const satisfies Record<string, ActivityChangedField>;

const ENTITY_ACTIVITY_FIELD_MAP = {
  name: "name",
  parentId: "parentFolder",
} as const satisfies Record<string, ActivityChangedField>;

const FIELD_ACTIVITY_FIELD_MAP = {
  content: "property",
} as const satisfies Record<string, ActivityChangedField>;

const mappedChangeKeys = (
  changes: Record<string, unknown> | null,
  mapping: Record<string, ActivityChangedField>,
): ActivityChangedField[] => {
  if (changes === null) {
    return [];
  }
  const changedFields: ActivityChangedField[] = [];
  for (const key of Object.keys(changes)) {
    const field = ownEntry(mapping, key);
    if (field !== undefined && !changedFields.includes(field)) {
      changedFields.push(field);
    }
  }
  return changedFields;
};

export const activityChangedFields = ({
  changes,
  entityKind,
  resourceType,
}: {
  changes: Record<string, unknown> | null;
  entityKind: string | null;
  resourceType: string;
}): ActivityChangedField[] => {
  if (resourceType === AUDIT_RESOURCE_TYPE.FIELD) {
    return mappedChangeKeys(changes, FIELD_ACTIVITY_FIELD_MAP);
  }
  if (resourceType === AUDIT_RESOURCE_TYPE.WORK_OBLIGATION) {
    return mappedChangeKeys(changes, WORK_OBLIGATION_ACTIVITY_FIELD_MAP);
  }
  return mappedChangeKeys(
    changes,
    entityKind === "task" ? TASK_ACTIVITY_FIELD_MAP : ENTITY_ACTIVITY_FIELD_MAP,
  );
};

/** A key text as a uuid, or null for the ids older rows hold in other forms. */
const uuidOrNull = (text: SQL) => sql`case
  when ${text} ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then ${text}::uuid
  else null
end`;

/**
 * An id computed from the audit row, as a one-row relation with the text in
 * `id` and its uuid in `key`. A lookup compares its own key with one of these
 * plain columns, never with an expression over them: under row-level security
 * PostgreSQL enters an index only with a leakproof condition, and a coalesce,
 * a pattern match, a cast from text or a subquery is not leakproof. The lookup
 * would then read the whole matter or organization for every row. `offset 0`
 * keeps the planner from merging the computation back into the comparison.
 */
const resolvedId = (id: SQL<string | null>, name: string) =>
  sql`(
    select "computed"."id", ${uuidOrNull(sql`"computed"."id"`)} as "key"
    from (select ${id} as "id" offset 0) as "computed"
    offset 0
  ) as ${sql.identifier(name)}`;

type ResourceEntriesOptions = {
  logs: Record<"resourceType" | "resourceId" | "createdAt" | "id", SQLWrapper>;
  resourceType: string;
  resourceId: SQL;
  direction: "ascending" | "descending";
};

/**
 * The entries of one resource, through the index that begins with it. A page
 * looks them up for each of its rows, so any other index in their order would
 * pass the matter's or the organization's entries once per row.
 */
const resourceEntries = ({
  logs,
  resourceType,
  resourceId,
  direction,
}: ResourceEntriesOptions) =>
  indexWalk({
    leads: [
      { column: logs.resourceType, value: sql`${resourceType}::text` },
      { column: logs.resourceId, value: resourceId },
    ],
    order: [logs.createdAt, logs.id],
    direction,
  });

const createEntitySnapshotExpressions = (context: AuditReadContext) => {
  const projectedChanges = auditReadChangesSql(context, auditLogs);
  const projectedVersionChanges = auditReadChangesSql(
    context,
    versionSnapshotAuditLogs,
  );
  const projectedEntityChanges = auditReadChangesSql(
    context,
    entitySnapshotAuditLogs,
  );
  const legacyEntityKind = () =>
    sql<string>`coalesce(
    ${auditLogs.metadata} ->> 'kind',
    ${projectedChanges} -> 'created' -> 'new' ->> 'kind',
    ${projectedChanges} -> 'deleted' -> 'old' ->> 'kind'
  )`;

  const legacyEntityVersionIdText = () => sql<string>`coalesce(
  nullif(${auditLogs.metadata} ->> 'entityVersionId', ''),
  case
    when ${auditLogs.resourceType} = ${AUDIT_RESOURCE_TYPE.ENTITY_VERSION}
      then ${auditLogs.resourceId}
    when ${auditLogs.resourceType} = ${AUDIT_RESOURCE_TYPE.FIELD}
      then split_part(${auditLogs.resourceId}, ':', 1)
  end
)`;

  // An obligation is recorded under the task it governs, so both name an item.
  const directEntityIdText = () => sql<string | null>`case
  when ${auditLogs.resourceType} in (${AUDIT_RESOURCE_TYPE.ENTITY}, ${AUDIT_RESOURCE_TYPE.WORK_OBLIGATION})
    then ${auditLogs.resourceId}
  else null
end`;

  const auditEntityIdSnapshot = () => sql<string | null>`coalesce(
  ${auditLogs.metadata} ->> 'entityId',
  ${projectedChanges} -> 'created' -> 'new' ->> 'entityId',
  ${projectedChanges} -> 'deleted' -> 'old' ->> 'entityId',
  ${directEntityIdText()}
)`;

  const versionEntries = resourceEntries({
    logs: versionSnapshotAuditLogs,
    resourceType: AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
    resourceId: sql`${auditLogs.resourceId}`,
    direction: "ascending",
  });

  const siblingVersionEntityIdSnapshot = () => sql<string | null>`(
  select coalesce(
    ${versionSnapshotAuditLogs.metadata} ->> 'entityId',
    ${projectedVersionChanges} -> 'created' -> 'new' ->> 'entityId',
    ${projectedVersionChanges} -> 'deleted' -> 'old' ->> 'entityId'
  )
  from ${auditLogs} as "version_snapshot_audit_logs"
  where ${versionSnapshotAuditLogs.organizationId} = ${auditLogs.organizationId}
    and ${versionSnapshotAuditLogs.workspaceId} = ${auditLogs.workspaceId}
    and ${auditLogs.resourceType} = ${AUDIT_RESOURCE_TYPE.ENTITY_VERSION}
    and ${versionEntries.condition}
    and coalesce(
      ${versionSnapshotAuditLogs.metadata} ->> 'entityId',
      ${projectedVersionChanges} -> 'created' -> 'new' ->> 'entityId',
      ${projectedVersionChanges} -> 'deleted' -> 'old' ->> 'entityId'
    ) is not null
  order by ${versionEntries.orderBy}
  limit 1
)`;

  const resolvedAuditEntityIdSnapshot = () => sql<string | null>`coalesce(
  ${auditEntityIdSnapshot()},
  ${siblingVersionEntityIdSnapshot()}
)`;

  const auditEntityNameSnapshot = () => sql<string | null>`coalesce(
  ${auditLogs.metadata} ->> 'entityName',
  ${auditLogs.metadata} ->> 'fileName',
  ${projectedChanges} -> 'created' -> 'new' ->> 'name',
  ${projectedChanges} -> 'created' -> 'new' ->> 'fileName',
  ${projectedChanges} -> 'deleted' -> 'old' ->> 'fileName',
  ${projectedChanges} -> 'deleted' -> 'old' ->> 'name'
)`;

  const auditEntityMimeTypeSnapshot = () => sql<string | null>`coalesce(
  ${auditLogs.metadata} ->> 'mimeType',
  ${projectedChanges} -> 'created' -> 'new' ->> 'mimeType',
  ${projectedChanges} -> 'deleted' -> 'old' ->> 'mimeType'
)`;

  const siblingVersionEntityNameSnapshot = () => sql<string | null>`(
  select coalesce(
    ${versionSnapshotAuditLogs.metadata} ->> 'entityName',
    ${versionSnapshotAuditLogs.metadata} ->> 'fileName',
    ${projectedVersionChanges} -> 'created' -> 'new' ->> 'name',
    ${projectedVersionChanges} -> 'created' -> 'new' ->> 'fileName',
    ${projectedVersionChanges} -> 'deleted' -> 'old' ->> 'fileName',
    ${projectedVersionChanges} -> 'deleted' -> 'old' ->> 'name'
  )
  from ${auditLogs} as "version_snapshot_audit_logs"
  where ${versionSnapshotAuditLogs.organizationId} = ${auditLogs.organizationId}
    and ${versionSnapshotAuditLogs.workspaceId} = ${auditLogs.workspaceId}
    and ${auditLogs.resourceType} = ${AUDIT_RESOURCE_TYPE.ENTITY_VERSION}
    and ${versionEntries.condition}
    and coalesce(
      ${versionSnapshotAuditLogs.metadata} ->> 'entityName',
      ${versionSnapshotAuditLogs.metadata} ->> 'fileName',
      ${projectedVersionChanges} -> 'created' -> 'new' ->> 'name',
      ${projectedVersionChanges} -> 'created' -> 'new' ->> 'fileName',
      ${projectedVersionChanges} -> 'deleted' -> 'old' ->> 'fileName',
      ${projectedVersionChanges} -> 'deleted' -> 'old' ->> 'name'
    ) is not null
  order by ${versionEntries.orderBy}
  limit 1
)`;

  const entityEntries = resourceEntries({
    logs: entitySnapshotAuditLogs,
    resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
    resourceId: sql`"audited_entity"."id"`,
    direction: "descending",
  });

  /**
   * The newest value a deletion of the row's entity recorded.
   */
  const deletedEntitySnapshot = (
    entityId: SQL<string | null>,
    value: SQL<string | null>,
  ) => sql<string | null>`(
  select "deleted_entity"."value"
  from ${resolvedId(entityId, "audited_entity")}
  cross join lateral (
    select ${value} as "value"
    from ${auditLogs} as "entity_snapshot_audit_logs"
    where ${entitySnapshotAuditLogs.organizationId} = ${auditLogs.organizationId}
      and ${entitySnapshotAuditLogs.workspaceId} = ${auditLogs.workspaceId}
      and ${entityEntries.condition}
      and ${value} is not null
    order by ${entityEntries.orderBy}
    limit 1
  ) as "deleted_entity"
)`;

  /**
   * The row's entity id, or null while the matter still holds that entity: its
   * target is then named by the entity itself, and looking for a deletion
   * would read the entity's whole history.
   */
  const missingEntityId = () => sql<string | null>`(
  select "resolved_entity"."id"
  from ${resolvedId(resolvedAuditEntityIdSnapshot(), "resolved_entity")}
  where not exists (
    select 1
    from ${entities}
    where ${entities.workspaceId} = ${auditLogs.workspaceId}
      and ${entities.id} = "resolved_entity"."key"
  )
)`;

  const siblingDeletedEntityKind = () =>
    deletedEntitySnapshot(
      resolvedAuditEntityIdSnapshot(),
      sql`${projectedEntityChanges} -> 'deleted' -> 'old' ->> 'kind'`,
    );

  /**
   * Whether the matter recorded the deletion of the row's entity. One that is
   * only out of the reader's sight has no such entry, so the feed neither
   * calls it deleted nor repeats a name an entry kept.
   */
  const entityDeletionRecorded = () =>
    sql<boolean>`${deletedEntitySnapshot(
      missingEntityId(),
      sql`${projectedEntityChanges} -> 'deleted' -> 'old' ->> 'kind'`,
    )} is not null`;

  const siblingDeletedEntityName = () =>
    deletedEntitySnapshot(
      missingEntityId(),
      sql`coalesce(
      ${projectedEntityChanges} -> 'deleted' -> 'old' ->> 'fileName',
      ${projectedEntityChanges} -> 'deleted' -> 'old' ->> 'name'
    )`,
    );

  const siblingDeletedEntityMimeType = () =>
    deletedEntitySnapshot(
      missingEntityId(),
      sql`${projectedEntityChanges} -> 'deleted' -> 'old' ->> 'mimeType'`,
    );

  const legacyRelatedEntityKind = () => sql<string | null>`(
  select "related_entity"."kind"
  from ${resolvedId(legacyEntityVersionIdText(), "audited_version")}
  cross join lateral (
    select ${entities.kind} as "kind"
    from ${entityVersions}
    inner join ${entities}
      on ${entities.id} = ${entityVersions.entityId}
      and ${entities.workspaceId} = ${auditLogs.workspaceId}
    where ${entityVersions.workspaceId} = ${auditLogs.workspaceId}
      and ${entityVersions.id} = "audited_version"."key"
    limit 1
  ) as "related_entity"
)`;

  const legacyDirectEntityKind = () => sql<string | null>`(
  select ${entities.kind}
  from ${resolvedId(directEntityIdText(), "direct_entity")}
  inner join ${entities}
    on ${entities.id} = "direct_entity"."key"
    and ${entities.workspaceId} = ${auditLogs.workspaceId}
  limit 1
)`;

  const legacyResourceKind = () =>
    sql<string>`coalesce(
    ${legacyEntityKind()},
    ${legacyDirectEntityKind()},
    ${legacyRelatedEntityKind()},
    ${siblingDeletedEntityKind()}
  )`;

  return {
    resolvedAuditEntityIdSnapshot,
    auditEntityNameSnapshot,
    auditEntityMimeTypeSnapshot,
    siblingVersionEntityNameSnapshot,
    entityDeletionRecorded,
    siblingDeletedEntityName,
    siblingDeletedEntityMimeType,
    legacyResourceKind,
  };
};

type CategoryRows =
  | { type: "one-walk"; condition: SQL | undefined }
  | {
      type: "two-walks";
      category: ActivityCategory;
      /** What the rows stored with the category meet besides. */
      stored: SQL | undefined;
      /** What the rows stored without a category meet to belong to it. */
      legacy: SQL | undefined;
    };

type CategoryRowsOptions = {
  legacyResourceKind: () => SQL<string>;
  legacyWorkspaceTeamEvent: () => SQL<boolean>;
};

/**
 * The rows of a category. Each side of `two-walks` fixes its category, so an
 * index hands its rows out newest first and the walk ends with the page. One
 * condition for both sides leaves no such index: the planner may then read
 * and sort everything the matter has left.
 */
const createCategoryRows = ({
  legacyResourceKind,
  legacyWorkspaceTeamEvent,
}: CategoryRowsOptions) => {
  const taskEntityResourceCondition = () =>
    and(
      inArray(auditLogs.resourceType, ENTITY_ACTIVITY_RESOURCE_TYPES),
      sql`${legacyResourceKind()} = 'task'`,
    ) ?? sql`false`;

  const legacyCategoryCondition = (category: ActivityCategory): SQL => {
    switch (category) {
      case "documents":
        return (
          or(
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.USER_FILE),
            and(
              inArray(auditLogs.resourceType, ENTITY_ACTIVITY_RESOURCE_TYPES),
              sql`coalesce(${legacyResourceKind()}, '') <> 'task'`,
            ),
          ) ?? sql`false`
        );
      case "tasks":
        return (
          and(
            inArray(auditLogs.resourceType, ENTITY_ACTIVITY_RESOURCE_TYPES),
            sql`${legacyResourceKind()} = 'task'`,
          ) ?? sql`false`
        );
      case "matter":
        return (
          and(
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.WORKSPACE),
            sql`NOT ${legacyWorkspaceTeamEvent()}`,
          ) ?? sql`false`
        );
      case "team":
        return (
          or(
            inArray(auditLogs.resourceType, [
              AUDIT_RESOURCE_TYPE.WORKSPACE_MEMBER,
              AUDIT_RESOURCE_TYPE.WORKSPACE_CONTACT,
            ]),
            and(
              eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.WORKSPACE),
              legacyWorkspaceTeamEvent(),
            ),
          ) ?? sql`false`
        );
      case "court":
        return eq(
          auditLogs.resourceType,
          AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK,
        );
      case "automation":
        return eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.FLOW_RUN);
      case "correspondence":
        return eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.CORRESPONDENCE);
      default: {
        category satisfies never;
        return panic(`Unhandled category: ${String(category)}`);
      }
    }
  };

  return (category: MatterActivityCategory): CategoryRows => {
    switch (category) {
      case "all":
        return { type: "one-walk", condition: undefined };
      case "tasks":
        // A task's entry counts whatever category it was stored with, so its
        // rows have no category to walk by.
        return {
          type: "one-walk",
          condition: or(
            eq(auditLogs.activityCategory, category),
            and(
              isNull(auditLogs.activityCategory),
              legacyCategoryCondition(category),
            ),
            taskEntityResourceCondition(),
          ),
        };
      case "documents":
        return {
          type: "two-walks",
          category,
          stored: or(
            notInArray(auditLogs.resourceType, [
              ...ENTITY_ACTIVITY_RESOURCE_TYPES,
            ]),
            sql`coalesce(${legacyResourceKind()}, '') <> 'task'`,
          ),
          legacy: legacyCategoryCondition(category),
        };
      case "automation":
        return {
          type: "two-walks",
          category,
          stored: undefined,
          legacy: or(
            ne(auditLogs.performerType, "user"),
            legacyCategoryCondition(category),
          ),
        };
      case "matter":
      case "team":
      case "court":
      case "correspondence":
        return {
          type: "two-walks",
          category,
          stored: undefined,
          legacy: legacyCategoryCondition(category),
        };
      default:
        category satisfies never;
        return panic(`Unhandled category: ${String(category)}`);
    }
  };
};

const createActivityExpressions = (context: AuditReadContext) => {
  const projectedChanges = auditReadChangesSql(context, auditLogs);
  const projectedContactChanges = auditReadChangesSql(
    context,
    contactSnapshotAuditLogs,
  );
  const activityColumns = {
    action: auditLogs.action,
    resourceType: auditLogs.resourceType,
    changes: projectedChanges,
  };
  const {
    resolvedAuditEntityIdSnapshot,
    auditEntityNameSnapshot,
    auditEntityMimeTypeSnapshot,
    siblingVersionEntityNameSnapshot,
    entityDeletionRecorded,
    siblingDeletedEntityName,
    siblingDeletedEntityMimeType,
    legacyResourceKind,
  } = createEntitySnapshotExpressions(context);
  const legacyWorkspaceTeamEvent = () =>
    sql<boolean>`(
    ${projectedChanges} ? 'membersAdded'
    OR ${projectedChanges} ? 'membersRemoved'
  )`;

  // The reviewed document's name as the run pinned it, so a review whose run
  // row is gone still names what it reviewed.
  const auditReviewDocumentName = () => sql<string | null>`case
  when ${auditLogs.resourceType} = ${AUDIT_RESOURCE_TYPE.DOCUMENT_REVIEW_RUN}
    then ${auditLogs.metadata} ->> 'documentName'
  else null
end`;

  const auditCorrespondenceSubject = () => sql<string | null>`case
  when ${auditLogs.resourceType} = ${AUDIT_RESOURCE_TYPE.CORRESPONDENCE}
    then coalesce(
      ${auditLogs.metadata} ->> 'subject',
      ${projectedChanges} -> 'subject' ->> 'new',
      ${projectedChanges} -> 'subject' ->> 'old',
      ${projectedChanges} -> 'created' -> 'new' ->> 'subject',
      ${projectedChanges} -> 'deleted' -> 'old' ->> 'subject'
    )
  else null
end`;

  const teamContactIdSnapshot = () => sql<string | null>`case
  when ${auditLogs.resourceType} = ${AUDIT_RESOURCE_TYPE.WORKSPACE_CONTACT}
    then coalesce(
      ${projectedChanges} -> 'created' -> 'new' ->> 'contactId',
      ${projectedChanges} -> 'deleted' -> 'old' ->> 'contactId'
    )
  else null
end`;

  const contactEntries = resourceEntries({
    logs: contactSnapshotAuditLogs,
    resourceType: AUDIT_RESOURCE_TYPE.CONTACT,
    resourceId: sql`"team_contact"."id"`,
    direction: "descending",
  });

  const teamContactNameSnapshot = () => sql<string | null>`(
  select coalesce(
  (
    select ${contacts.displayName}
    from ${contacts}
    where ${contacts.organizationId} = ${auditLogs.organizationId}
      and ${contacts.id} = "team_contact"."key"
    limit 1
  ),
  (
    select ${projectedContactChanges} -> 'deleted' -> 'old' ->> 'displayName'
    from ${auditLogs} as "contact_snapshot_audit_logs"
    where ${contactSnapshotAuditLogs.organizationId} = ${auditLogs.organizationId}
      and ${contactSnapshotAuditLogs.workspaceId} is null
      and ${contactEntries.condition}
    order by ${contactEntries.orderBy}
    limit 1
  )
  )
  from ${resolvedId(teamContactIdSnapshot(), "team_contact")}
)`;

  const teamUserIdSnapshot = () => sql<string | null>`case
  when ${auditLogs.resourceType} = ${AUDIT_RESOURCE_TYPE.WORKSPACE_MEMBER}
    then coalesce(
      ${projectedChanges} -> 'created' -> 'new' ->> 'userId',
      ${projectedChanges} -> 'deleted' -> 'old' ->> 'userId'
    )
  when ${auditLogs.resourceType} = ${AUDIT_RESOURCE_TYPE.WORKSPACE}
    and jsonb_array_length(
      case
        when jsonb_typeof(${projectedChanges} -> 'membersAdded' -> 'new') = 'array'
          then ${projectedChanges} -> 'membersAdded' -> 'new'
        else '[]'::jsonb
      end
    ) = 1
    then ${projectedChanges} -> 'membersAdded' -> 'new' ->> 0
  else null
end`;

  const categoryRows = createCategoryRows({
    legacyResourceKind,
    legacyWorkspaceTeamEvent,
  });

  const activityActionCondition = (action: MatterActivityAction): SQL => {
    if (action === "all") {
      return sql`true`;
    }
    return sql`${auditReadActivityActionSql()} = ${action}`;
  };

  return {
    projectedChanges,
    resolvedAuditEntityIdSnapshot,
    auditEntityNameSnapshot,
    auditEntityMimeTypeSnapshot,
    siblingVersionEntityNameSnapshot,
    entityDeletionRecorded,
    siblingDeletedEntityName,
    siblingDeletedEntityMimeType,
    legacyResourceKind,
    legacyWorkspaceTeamEvent,
    auditReviewDocumentName,
    auditCorrespondenceSubject,
    teamContactNameSnapshot,
    teamUserIdSnapshot,
    categoryRows,
    activityActionCondition,
    activityColumns,
  };
};

const activityCursor = createTimestampIdCursorCodec({
  column: auditLogs.createdAt,
  brandId: brandPersistedAuditLogId,
});

type ActivityTarget = {
  // Matter colour, so a `matter` target renders its own glyph colour
  // instead of a mono one. Null for every other kind.
  color: string | null;
  /** Its deletion is on record. One out of the reader's sight is not deleted. */
  deleted: boolean;
  encrypted: boolean | null;
  entityId: string | null;
  fieldId: string | null;
  /**
   * The file has a generated preview image, served by the matter file
   * thumbnail route for `fieldId`. The thumbnail's own id stays server-side.
   */
  hasThumbnail: boolean;
  id: string;
  kind:
    | EntityTargetKind
    | "automation"
    | "court"
    | "correspondence"
    | "documentReviewRun"
    | "matter"
    | "playbook"
    | "team"
    | "translationRun";
  mimeType: string | null;
  name: string | null;
  pdfFileId: string | null;
  /** ThumbHash `data:image/png;base64,...` blur shown before the thumbnail. */
  placeholder: string | null;
  propertyId: string | null;
};

// Derived from the entities column enum (itself from ENTITY_KINDS), so the
// activity contract cannot drift from the persisted kind set.
type EntityTargetKind = (typeof entities.$inferSelect)["kind"];

type EntityTarget = Omit<ActivityTarget, "kind"> & {
  kind: EntityTargetKind;
};

type ActivityUser = {
  deletedAt: string | null;
  id: string;
  image: string | null;
  name: string | null;
  type: "user";
};

export type MatterActivityItem = {
  action: VisibleActivityAction | "add" | "remove";
  activityAt: string;
  approval: {
    status: (typeof auditLogs.$inferSelect)["approvalStatus"];
    user: ActivityUser | null;
  };
  category: ActivityCategory;
  id: SafeId<"auditLog">;
  performer:
    | ActivityUser
    | {
        name: string | null;
        type: Exclude<(typeof auditLogs.$inferSelect)["performerType"], "user">;
      };
  changedFields: ActivityChangedField[];
  detail: ActivityDetail;
  runId: string | null;
  target: ActivityTarget;
  trigger: {
    source: string | null;
    type: (typeof auditLogs.$inferSelect)["triggerType"];
    user: ActivityUser | null;
  };
};

export type MatterActivityPage = {
  items: MatterActivityItem[];
  limit: number;
  nextCursor: string | null;
};

type ActivityReadTransaction = Pick<
  PgAsyncDatabase<PgQueryResultHKT>,
  "execute" | "select" | "selectDistinct"
> & { query: Pick<Transaction["query"], "workspaces"> };

type ReadOverviewActivityPageOptions = {
  /** Reads the public corpus, apart from the matter's own transaction. */
  readDecisionNames: ReadLinkedDecisionNames;
  featureAccessSnapshot: FeatureAccessSnapshot | undefined;
  userId: string | null;
  cursor: string | null;
  filters: MatterActivityFilters;
  limit: number;
  organizationId: SafeId<"organization">;
  safeDb: <T>(
    read: (tx: ActivityReadTransaction) => Promise<T>,
  ) => Promise<Result<T, SafeDbError>>;
  workspaceId: SafeId<"workspace">;
};

type ReadOverviewActivityExportOptions = Omit<
  ReadOverviewActivityPageOptions,
  "cursor" | "limit"
> & { cap: number };

type ReadOverviewActivityOptions = Omit<
  ReadOverviewActivityPageOptions,
  "cursor" | "limit"
> & {
  read:
    | { type: "page"; cursor: string | null; limit: number }
    | { type: "export"; cap: number };
};

const normalizeActivityReadWindow = (
  read: ReadOverviewActivityOptions["read"],
) => {
  switch (read.type) {
    case "page": {
      const limit = normalizeTenantPageLimit(read.limit);
      return { limit, rowLimit: limit + 1, cursorValue: read.cursor };
    }
    case "export":
      return {
        limit: read.cap,
        rowLimit: boundedReadLimit(read.cap),
        cursorValue: null,
      };
    default: {
      read satisfies never;
      return panic("Unsupported activity read mode");
    }
  }
};

const readOverviewActivity = async ({
  read,
  readDecisionNames,
  filters,
  featureAccessSnapshot,
  userId,
  organizationId,
  safeDb,
  workspaceId,
}: ReadOverviewActivityOptions): Promise<
  Result<MatterActivityPage, HandlerError | SafeDbError>
> =>
  await Result.gen(async function* () {
    const {
      projectedChanges,
      resolvedAuditEntityIdSnapshot,
      auditEntityNameSnapshot,
      auditEntityMimeTypeSnapshot,
      siblingVersionEntityNameSnapshot,
      entityDeletionRecorded,
      siblingDeletedEntityName,
      siblingDeletedEntityMimeType,
      legacyResourceKind,
      legacyWorkspaceTeamEvent,
      auditReviewDocumentName,
      auditCorrespondenceSubject,
      teamContactNameSnapshot,
      teamUserIdSnapshot,
      categoryRows,
      activityActionCondition,
      activityColumns,
    } = createActivityExpressions({
      featureAccessSnapshot,
      principal: { organizationId, userId },
    });
    const { limit, rowLimit, cursorValue } = normalizeActivityReadWindow(read);
    const fromDate =
      filters.from === null ? null : timestampMicroseconds(filters.from);
    const toExclusiveDate =
      filters.toExclusive === null
        ? null
        : timestampMicroseconds(filters.toExclusive);
    if (
      (filters.from !== null && fromDate === null) ||
      (filters.toExclusive !== null && toExclusiveDate === null) ||
      (fromDate !== null &&
        toExclusiveDate !== null &&
        fromDate >= toExclusiveDate)
    ) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid date range" }),
      );
    }
    const filteredCursor = bindActivityCursorToFilters({
      codec: activityCursor,
      filters,
    });
    const cursor = cursorValue ? filteredCursor.decode(cursorValue) : null;
    if (cursorValue !== null && cursor === null) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid cursor" }),
      );
    }

    const conditions = [
      eq(auditLogs.organizationId, organizationId),
      visibleActivityCondition(),
    ];

    if (filters.action !== "all") {
      conditions.push(activityActionCondition(filters.action));
    }
    if (filters.actorId !== null) {
      conditions.push(
        and(
          eq(auditLogs.performerType, "user"),
          sql`coalesce(${auditLogs.performerId}, ${auditLogs.userId}) = ${filters.actorId}`,
        ) ?? sql`false`,
      );
    }
    if (fromDate !== null) {
      conditions.push(
        sql`${auditLogs.createdAt} >= ${filters.from}::timestamptz`,
      );
    }
    if (toExclusiveDate !== null) {
      conditions.push(
        sql`${auditLogs.createdAt} < ${filters.toExclusive}::timestamptz`,
      );
    }

    if (cursor) {
      const cursorCondition = filteredCursor.keysetAfter({
        cursor,
        idColumn: auditLogs.id,
        direction: "descending",
      });
      if (cursorCondition) {
        conditions.push(cursorCondition);
      }
    }

    const result = yield* Result.await(
      safeDb(async (tx) => {
        const category = categoryRows(filters.category);
        // What came with a forwarded original is part of the original's entry.
        const inScope = and(
          allOf(conditions),
          notInArray(
            auditLogs.resourceId,
            tx
              .select({
                id: sql<string>`${correspondenceCoverings.coveringId}::text`,
              })
              .from(correspondenceCoverings)
              .where(eq(correspondenceCoverings.workspaceId, workspaceId)),
          ),
        );
        const matter = {
          column: auditLogs.workspaceId,
          value: sql`${workspaceId}::uuid`,
        };
        const pageRows = newestAuditRows(tx, {
          limit: rowLimit,
          walks:
            category.type === "one-walk"
              ? [
                  {
                    leads: [matter],
                    condition: and(inScope, category.condition),
                  },
                ]
              : [
                  {
                    leads: [
                      matter,
                      {
                        column: auditLogs.activityCategory,
                        value: sql`${category.category}::text`,
                      },
                    ],
                    condition: and(inScope, category.stored),
                  },
                  {
                    leads: [
                      matter,
                      { column: auditLogs.activityCategory, value: null },
                    ],
                    condition: and(inScope, category.legacy),
                  },
                ],
        });
        const query = tx
          .select({
            action: sql<VisibleActivityAction>`${auditLogs.action}`,
            changes: projectedChanges.as("activity_changes"),
            activityCategory: auditLogs.activityCategory,
            correspondenceSubjectSnapshot: auditCorrespondenceSubject(),
            approvalStatus: auditLogs.approvalStatus,
            approvedByUserId: auditLogs.approvedByUserId,
            createdAt: auditLogs.createdAt,
            createdAtCursor: activityCursor.cursorValue.as("created_at_cursor"),
            assigneeUserId: sql<
              string | null
            >`${auditLogs.metadata} ->> 'assigneeUserId'`,
            decisionId: sql<
              string | null
            >`${auditLogs.metadata} ->> 'decisionId'`,
            entityDeletionRecorded: entityDeletionRecorded(),
            entityIdSnapshot: resolvedAuditEntityIdSnapshot(),
            entityMimeTypeSnapshot: sql<string | null>`coalesce(
              ${auditEntityMimeTypeSnapshot()},
              ${siblingDeletedEntityMimeType()}
            )`,
            entityNameSnapshot: sql<string | null>`coalesce(
              ${auditEntityNameSnapshot()},
              ${siblingDeletedEntityName()},
              ${siblingVersionEntityNameSnapshot()}
            )`,
            id: auditLogs.id,
            legacyKind: legacyResourceKind(),
            legacyWorkspaceTeamEvent: legacyWorkspaceTeamEvent(),
            legislationDocumentId: sql<
              string | null
            >`${auditLogs.metadata} ->> 'documentId'`,
            metadataChange: sql<
              string | null
            >`${auditLogs.metadata} ->> 'change'`,
            linkSourceId: sql<
              string | null
            >`${auditLogs.metadata} ->> 'sourceEntityId'`,
            linkTargetId: sql<
              string | null
            >`${auditLogs.metadata} ->> 'targetEntityId'`,
            performerId: auditLogs.performerId,
            performerName: auditLogs.performerName,
            performerType: auditLogs.performerType,
            resourceId: auditLogs.resourceId,
            resourceType: auditLogs.resourceType,
            reviewDocumentNameSnapshot: auditReviewDocumentName(),
            relationshipChange: auditRelationshipChangeSql(activityColumns),
            runId: auditLogs.runId,
            triggerSource: auditLogs.triggerSource,
            triggerType: auditLogs.triggerType,
            triggerUserId: auditLogs.triggerUserId,
            teamContactNameSnapshot: teamContactNameSnapshot(),
            teamUserIdSnapshot: teamUserIdSnapshot(),
            userId: auditLogs.userId,
          })
          .from(pageRows)
          .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id));

        // Every walk of the page has an index that hands its rows out newest
        // first. The category and visibility conditions name the same resource
        // types several times, so the planner expects fewer matches than a
        // page holds; it would then gather the organization's rows of those
        // types from another index and sort them.
        const bounded = await readInIndexOrder(tx, async () =>
          read.type === "export"
            ? await readBounded(query, read.cap)
            : { type: "complete" as const, rows: await query.limit(rowLimit) },
        );
        if (bounded.type === "overflow") {
          return bounded;
        }
        const { rows } = bounded;

        const directEntityIds = rows
          .filter((row) => row.resourceType === AUDIT_RESOURCE_TYPE.ENTITY)
          .map((row) => brandPersistedEntityId(row.resourceId));
        const directVersionIds = rows
          .filter(
            (row) => row.resourceType === AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
          )
          .map((row) => brandPersistedEntityVersionId(row.resourceId));
        const fieldResources = rows
          .filter((row) => row.resourceType === AUDIT_RESOURCE_TYPE.FIELD)
          .map((row) => ({
            resourceId: row.resourceId,
            parsed: parseFieldAuditResourceId(row.resourceId),
          }));
        const fieldIds = fieldResources.flatMap(({ parsed }) =>
          parsed?.type === "field" ? [parsed.fieldId] : [],
        );
        const compositeFieldVersions = fieldResources.flatMap(
          ({ parsed, resourceId }) =>
            parsed?.type === "cell"
              ? [[resourceId, parsed.entityVersionId] as const]
              : [],
        );
        const fieldRows =
          fieldIds.length === 0
            ? []
            : await tx
                .select({
                  entityVersionId: fields.entityVersionId,
                  id: fields.id,
                })
                .from(fields)
                .where(
                  and(
                    eq(fields.workspaceId, workspaceId),
                    inArray(fields.id, fieldIds),
                  ),
                );
        const versionIds = [
          ...new Set([
            ...directVersionIds,
            ...fieldRows.map((row) => row.entityVersionId),
            ...compositeFieldVersions.map(([, versionId]) => versionId),
          ]),
        ];
        const versionRows =
          versionIds.length === 0
            ? []
            : await tx
                .select({
                  id: entityVersions.id,
                  entityId: entityVersions.entityId,
                })
                .from(entityVersions)
                .where(
                  and(
                    eq(entityVersions.workspaceId, workspaceId),
                    inArray(entityVersions.id, versionIds),
                  ),
                );
        // A review row names its run; what the reader needs is the document
        // that was reviewed, which the run row holds. The audit metadata
        // carries the same identity for a run that has since been deleted.
        const reviewRunIds = rows
          .filter(
            (row) =>
              row.resourceType === AUDIT_RESOURCE_TYPE.DOCUMENT_REVIEW_RUN,
          )
          .map((row) => brandPersistedDocumentReviewRunId(row.resourceId));
        const reviewRunRows =
          reviewRunIds.length === 0
            ? []
            : await tx
                .select({
                  entityId: documentReviewRuns.entityId,
                  id: documentReviewRuns.id,
                })
                .from(documentReviewRuns)
                .where(
                  and(
                    eq(documentReviewRuns.workspaceId, workspaceId),
                    inArray(documentReviewRuns.id, reviewRunIds),
                  ),
                );
        const entityIds = [
          ...new Set([
            ...directEntityIds,
            ...versionRows.map((row) => row.entityId),
            ...reviewRunRows.map((row) => brandPersistedEntityId(row.entityId)),
            ...rows.flatMap((row) => {
              const linkedEntityId = activityLinkedEntityId(row);
              return [row.entityIdSnapshot, linkedEntityId].flatMap((id) =>
                id ? [brandPersistedEntityId(id)] : [],
              );
            }),
          ]),
        ];
        const entityFile = sql<EntityFile | null>`(
          select jsonb_build_object(
            'id', ${fields.id},
            'propertyId', ${fields.propertyId},
            'fileName', ${fields.content}->>'fileName',
            'mimeType', ${fields.content}->>'mimeType',
            'pdfFileId', ${fields.content}->>'pdfFileId',
            'encrypted', ${fields.content}->'encrypted',
            'hasThumbnail', ${fields.content}->>'thumbnailFileId' is not null,
            'placeholder', ${fields.content}->>'placeholder'
          )
          from ${fields}
          where ${fields.workspaceId} = ${entities.workspaceId}
            and ${fields.entityVersionId} = ${entities.currentVersionId}
            and ${fields.content}->>'type' = 'file'
          order by ${fields.id}
          limit 1
        )`;
        const entityRows =
          entityIds.length === 0
            ? []
            : await tx
                .select({
                  file: entityFile,
                  id: entities.id,
                  kind: entities.kind,
                  name: entities.name,
                })
                .from(entities)
                .where(
                  and(
                    eq(entities.workspaceId, workspaceId),
                    inArray(entities.id, entityIds),
                  ),
                );
        const flowRunIds = linkedIds(rows, {
          resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
          idOf: ({ resourceId }) => resourceId,
        }).map(brandPersistedFlowRunId);
        const flowRunRows =
          flowRunIds.length === 0
            ? []
            : await tx
                .select({
                  id: flowRuns.id,
                  name: sql<
                    string | null
                  >`${flowRuns.definitionSnapshot} ->> 'name'`,
                })
                .from(flowRuns)
                .where(
                  and(
                    eq(flowRuns.workspaceId, workspaceId),
                    inArray(flowRuns.id, flowRunIds),
                  ),
                );
        const playbookIds = linkedIds(rows, {
          resourceType: AUDIT_RESOURCE_TYPE.PLAYBOOK,
          idOf: ({ resourceId }) => resourceId,
        }).map(brandPersistedPlaybookDefinitionId);
        const playbookRows =
          playbookIds.length === 0
            ? []
            : await tx
                .select({
                  id: playbookDefinitions.id,
                  name: playbookDefinitions.name,
                })
                .from(playbookDefinitions)
                .where(
                  and(
                    eq(playbookDefinitions.organizationId, organizationId),
                    inArray(playbookDefinitions.id, playbookIds),
                  ),
                );
        const legislationNames = await readLinkedLegislationNames(tx, {
          rows,
          workspaceId,
        });
        const workspace = await tx.query.workspaces.findFirst({
          where: {
            id: { eq: workspaceId },
            organizationId: { eq: organizationId },
          },
          columns: { color: true, name: true },
        });

        const strangers = await readUnverifiedAssignees(tx, {
          rows,
          organizationId,
        });
        const actorIds = [
          ...new Set(
            rows
              .flatMap((row) => [
                row.performerType === "user"
                  ? (row.performerId ?? row.userId)
                  : null,
                row.triggerUserId,
                row.approvedByUserId,
                row.teamUserIdSnapshot,
                namedAssigneeUserId(row, strangers),
              ])
              .filter((id): id is string => id !== null),
          ),
        ];
        const actors = await readAuthorIdentities(tx, actorIds);
        return {
          type: "complete" as const,
          actors,
          compositeFieldVersions,
          entityRows,
          fieldRows,
          flowRunRows,
          legislationNames,
          playbookRows,
          reviewRunRows,
          rows,
          strangers,
          versionRows,
          workspace,
        };
      }),
    );

    if (result.type === "overflow") {
      return Result.err(
        new HandlerError({
          status: 413,
          message: `The export exceeds ${result.cap} rows. Narrow the filters and try again.`,
        }),
      );
    }

    const decisionNamesRead = await Result.tryPromise(
      async () =>
        await readDecisionNames(
          linkedIds(result.rows, {
            resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK,
            idOf: (row) => row.decisionId,
          }).map(brandPersistedCaseLawDecisionId),
        ),
    );
    if (Result.isError(decisionNamesRead)) {
      observeFailure(decisionNamesRead.error, {
        sink: DECISION_NAMES_UNREAD,
        ctx: { workspaceId },
      });
    }
    // The public corpus only lends its names: without it the matter's own
    // story still reads, with the decisions unnamed.
    const decisionNames = decisionNamesRead.unwrapOr(new Map<string, string>());

    const actorMap = new Map(
      result.actors.map((actor) => [
        actor.id,
        {
          deletedAt: actor.deletedAt?.toISOString() ?? null,
          id: actor.id,
          image: actor.image,
          name: actor.name || actor.email,
          type: "user" as const,
        },
      ]),
    );
    const entityMap = new Map(
      result.entityRows.map((entity) => [entity.id, toEntityTarget(entity)]),
    );
    const versionEntityMap = new Map(
      result.versionRows.map((version) => [version.id, version.entityId]),
    );
    const reviewRunEntityMap = new Map<string, string>(
      result.reviewRunRows.map((run) => [run.id, run.entityId]),
    );
    const automationNames = new Map<string, string | null>(
      result.flowRunRows.map(({ id, name }) => [id, name]),
    );
    const playbookNames = new Map<string, string>(
      result.playbookRows.map(({ id, name }) => [id, name]),
    );
    const courtTargetName = (row: (typeof result.rows)[number]) => {
      switch (row.resourceType) {
        case AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK:
          return row.decisionId === null
            ? null
            : (decisionNames.get(row.decisionId) ?? null);
        case AUDIT_RESOURCE_TYPE.LEGISLATION_MATTER_LINK:
          return result.legislationNames.get(row.resourceId) ?? null;
        default:
          // A reader's own mark follows its sharing scope, so the feed never
          // says which document it sits on.
          return null;
      }
    };
    const fieldVersionMap = new Map([
      ...result.fieldRows.map(
        (field) => [field.id, field.entityVersionId] as const,
      ),
      ...result.compositeFieldVersions,
    ]);
    const page = createCursorPage({
      rows: result.rows,
      limit,
      cursorForItem: (item) =>
        filteredCursor.encode(item.createdAtCursor, item.id),
    });

    const payload: MatterActivityPage = {
      items: page.items.map((row) => {
        const performerId = row.performerId ?? row.userId;
        const category = resolveActivityCategory({
          kind: row.legacyKind,
          persistedCategory: row.activityCategory,
          resourceType: row.resourceType,
          workspaceTeamEvent: row.legacyWorkspaceTeamEvent,
        });
        const performer =
          row.performerType === "user"
            ? (actorMap.get(performerId) ?? {
                deletedAt: null,
                id: performerId,
                image: null,
                name: null,
                type: "user" as const,
              })
            : {
                name: row.performerName,
                type: row.performerType,
              };

        const linkedEntityId = activityLinkedEntityId(row);
        const assigneeUserId = namedAssigneeUserId(row, result.strangers);

        return {
          action: resolveActivityAction({
            action: row.action,
            relationshipChange: row.relationshipChange,
          }),
          activityAt: row.createdAt.toISOString(),
          approval: {
            status: row.approvalStatus,
            user: row.approvedByUserId
              ? (actorMap.get(row.approvedByUserId) ?? null)
              : null,
          },
          category,
          changedFields: activityChangedFields({
            changes: row.changes,
            entityKind: row.legacyKind,
            resourceType: row.resourceType,
          }),
          detail: resolveActivityDetail({
            changes: row.changes,
            metadataChange: row.metadataChange,
            linkedName:
              linkedEntityId === null
                ? null
                : (entityMap.get(brandPersistedEntityId(linkedEntityId))
                    ?.name ?? null),
            personName:
              assigneeUserId === null
                ? null
                : (actorMap.get(assigneeUserId)?.name ?? null),
            resourceType: row.resourceType,
          }),
          id: row.id,
          performer,
          runId: resolveActivityRunId({
            resourceId: row.resourceId,
            resourceType: row.resourceType,
            runId: row.runId,
          }),
          target: targetForRow({
            automationName: automationNames.get(row.resourceId) ?? null,
            category,
            correspondenceSubjectSnapshot: row.correspondenceSubjectSnapshot,
            courtTargetName: courtTargetName(row),
            entityDeletionRecorded: row.entityDeletionRecorded,
            entityMap,
            entityIdSnapshot: row.entityIdSnapshot,
            entityKindSnapshot: row.legacyKind,
            entityMimeTypeSnapshot: row.entityMimeTypeSnapshot,
            entityNameSnapshot: row.entityNameSnapshot,
            fieldVersionMap,
            matterColor: result.workspace?.color ?? null,
            matterName: result.workspace?.name ?? null,
            playbookName: playbookNames.get(row.resourceId) ?? null,
            resourceId: row.resourceId,
            resourceType: row.resourceType,
            reviewDocumentNameSnapshot: row.reviewDocumentNameSnapshot,
            reviewRunEntityMap,
            teamTargetName: row.teamUserIdSnapshot
              ? (actorMap.get(row.teamUserIdSnapshot)?.name ?? null)
              : row.teamContactNameSnapshot,
            versionEntityMap,
          }),
          trigger: {
            source: row.triggerSource,
            type: row.triggerType,
            user: row.triggerUserId
              ? (actorMap.get(row.triggerUserId) ?? null)
              : null,
          },
        };
      }),
      limit: page.limit,
      nextCursor: page.nextCursor,
    };

    return Result.ok(payload);
  });

export const readOverviewActivityPage = async ({
  cursor,
  limit,
  ...options
}: ReadOverviewActivityPageOptions) =>
  await readOverviewActivity({
    ...options,
    read: { type: "page", cursor, limit },
  });

export const readOverviewActivityExport = async ({
  cap,
  ...options
}: ReadOverviewActivityExportOptions) =>
  (
    await readOverviewActivity({ ...options, read: { type: "export", cap } })
  ).map((page) => page.items);

type LinkedIdsOptions<TRow> = {
  resourceType: string;
  idOf: (row: TRow) => string | null;
};

/** The distinct ids the rows of one resource type recorded. */
const linkedIds = <TRow extends { resourceType: string }>(
  rows: readonly TRow[],
  { resourceType, idOf }: LinkedIdsOptions<TRow>,
): string[] => [
  ...new Set(
    rows.flatMap((row) => {
      const id = row.resourceType === resourceType ? idOf(row) : null;
      return id !== null && isUuid(id) ? [id] : [];
    }),
  ),
];

type AssigneeRow = Parameters<typeof activityAssigneeUserId>[0] & {
  metadataChange: string | null;
};

/**
 * A removal used to be recorded for any id a request named, assigned or not,
 * so its own word is not enough to look a person up.
 */
const removedAssigneeUserId = ({
  assigneeUserId,
  metadataChange,
}: AssigneeRow): string | null =>
  metadataChange === TASK_ASSIGNEE_AUDIT_CHANGE.REMOVED ? assigneeUserId : null;

type ReadUnverifiedAssigneesOptions = {
  rows: readonly AssigneeRow[];
  organizationId: SafeId<"organization">;
};

/** The people removal entries name who are not in the organization. */
const readUnverifiedAssignees = async (
  tx: Pick<ActivityReadTransaction, "select">,
  { rows, organizationId }: ReadUnverifiedAssigneesOptions,
): Promise<ReadonlySet<string>> => {
  const named = new Set(
    rows.map(removedAssigneeUserId).filter((id): id is string => id !== null),
  );
  if (named.size === 0) {
    return named;
  }
  const members = await tx
    .select({ userId: member.userId })
    .from(member)
    .where(
      and(
        eq(member.organizationId, organizationId),
        inArray(member.userId, [...named]),
      ),
    );
  for (const { userId } of members) {
    named.delete(userId);
  }
  return named;
};

const namedAssigneeUserId = (
  row: AssigneeRow,
  strangers: ReadonlySet<string>,
): string | null => {
  const removed = removedAssigneeUserId(row);
  return removed !== null && strangers.has(removed)
    ? null
    : activityAssigneeUserId(row);
};

type ReadLinkedLegislationNamesOptions = {
  rows: readonly {
    legislationDocumentId: string | null;
    resourceId: string;
    resourceType: string;
  }[];
  workspaceId: SafeId<"workspace">;
};

/**
 * The title of the statute each legislation link is about, by link id. A
 * removed link says so in its own entry; an entry from before that was
 * recorded is named while its link still stands.
 */
const readLinkedLegislationNames = async (
  tx: Pick<ActivityReadTransaction, "select">,
  { rows, workspaceId }: ReadLinkedLegislationNamesOptions,
): Promise<Map<string, string>> => {
  const links = rows.filter(
    (row) => row.resourceType === AUDIT_RESOURCE_TYPE.LEGISLATION_MATTER_LINK,
  );
  const documentIdByLink = new Map<string, string>();
  for (const { legislationDocumentId, resourceId } of links) {
    if (legislationDocumentId !== null && isUuid(legislationDocumentId)) {
      documentIdByLink.set(resourceId, legislationDocumentId);
    }
  }
  const unrecordedLinkIds = links
    .filter(
      ({ resourceId }) =>
        isUuid(resourceId) && !documentIdByLink.has(resourceId),
    )
    .map(({ resourceId }) => brandPersistedLegislationMatterLinkId(resourceId));
  if (unrecordedLinkIds.length > 0) {
    const standing = await tx
      .select({
        documentId: legislationMatterLinks.documentId,
        id: legislationMatterLinks.id,
      })
      .from(legislationMatterLinks)
      .where(
        and(
          eq(legislationMatterLinks.workspaceId, workspaceId),
          inArray(legislationMatterLinks.id, unrecordedLinkIds),
        ),
      );
    for (const { documentId, id } of standing) {
      documentIdByLink.set(id, documentId);
    }
  }
  if (documentIdByLink.size === 0) {
    return new Map();
  }
  const documents = await tx
    .select({ id: legislationDocuments.id, title: legislationDocuments.title })
    .from(legislationDocuments)
    .where(
      inArray(
        legislationDocuments.id,
        [...new Set(documentIdByLink.values())].map(
          brandPersistedLegislationDocumentId,
        ),
      ),
    );
  const titles = new Map<string, string>(
    documents.map(({ id, title }) => [id, title]),
  );
  return new Map(
    [...documentIdByLink].flatMap(([linkId, documentId]) => {
      const title = titles.get(documentId);
      return title === undefined ? [] : [[linkId, title] as const];
    }),
  );
};

type EntityRow = {
  file: EntityFile | null;
  id: string;
  kind: (typeof entities.$inferSelect)["kind"];
  name: string;
};

type EntityFile = {
  encrypted: boolean;
  fileName: string;
  hasThumbnail: boolean;
  id: string;
  mimeType: string;
  pdfFileId: string | null;
  placeholder: string | null;
  propertyId: string;
};

const toEntityTarget = (entity: EntityRow): EntityTarget => {
  const file = entity.kind === "task" ? null : entity.file;
  return {
    color: null,
    deleted: false,
    encrypted: file?.encrypted ?? null,
    entityId: entity.id,
    fieldId: file?.id ?? null,
    hasThumbnail: file?.hasThumbnail ?? false,
    id: entity.id,
    kind: entity.kind,
    mimeType: file?.mimeType ?? null,
    name: file?.fileName ?? entity.name,
    pdfFileId: file?.pdfFileId ?? null,
    placeholder: file?.placeholder ?? null,
    propertyId: file?.propertyId ?? null,
  };
};

type TargetForRowOptions = {
  automationName: string | null;
  category: ActivityCategory;
  correspondenceSubjectSnapshot: string | null;
  courtTargetName: string | null;
  entityDeletionRecorded: boolean;
  entityMap: Map<string, EntityTarget>;
  entityIdSnapshot: string | null;
  entityKindSnapshot: string | null;
  entityMimeTypeSnapshot: string | null;
  entityNameSnapshot: string | null;
  fieldVersionMap: Map<string, string>;
  matterColor: string | null;
  matterName: string | null;
  playbookName: string | null;
  resourceId: string;
  resourceType: string;
  reviewDocumentNameSnapshot: string | null;
  reviewRunEntityMap: Map<string, string>;
  teamTargetName: string | null;
  versionEntityMap: Map<string, string>;
};

const targetForRow = ({
  automationName,
  category,
  correspondenceSubjectSnapshot,
  courtTargetName,
  entityDeletionRecorded,
  entityMap,
  entityIdSnapshot,
  entityKindSnapshot,
  entityMimeTypeSnapshot,
  entityNameSnapshot,
  fieldVersionMap,
  matterColor,
  matterName,
  playbookName,
  resourceId,
  resourceType,
  reviewDocumentNameSnapshot,
  reviewRunEntityMap,
  teamTargetName,
  versionEntityMap,
}: TargetForRowOptions): ActivityTarget => {
  const entityTarget = (entityId: string): ActivityTarget =>
    entityMap.get(entityId) ??
    absentEntityTarget({
      category,
      deleted: entityDeletionRecorded,
      id: entityId,
      kindSnapshot: entityKindSnapshot,
      mimeType: entityMimeTypeSnapshot,
      name: entityNameSnapshot,
    });

  /** A row about a run on a document: named and opened as that document. */
  const runTarget = (
    kind: "documentReviewRun" | "translationRun",
    { entityId, name }: { entityId: string | null; name: string | null },
  ): ActivityTarget => {
    const document = entityId === null ? undefined : entityMap.get(entityId);
    // The run's own id, so consecutive entries of one run stay one row.
    return document === undefined
      ? {
          ...genericTarget({ color: null, id: resourceId, kind, name }),
          deleted: entityDeletionRecorded,
        }
      : { ...document, id: resourceId, kind };
  };

  const source = activityTargetSource(resourceType);
  switch (source) {
    case "entity":
      return entityTarget(resourceId);
    case "entityVersion": {
      const entityId = versionEntityMap.get(resourceId) ?? entityIdSnapshot;
      return entityId
        ? entityTarget(entityId)
        : absentEntityTarget({ category, deleted: false, id: resourceId });
    }
    case "field": {
      const versionId = fieldVersionMap.get(resourceId);
      const entityId =
        (versionId ? versionEntityMap.get(versionId) : null) ??
        entityIdSnapshot;
      return entityId
        ? entityTarget(entityId)
        : absentEntityTarget({ category, deleted: false, id: resourceId });
    }
    case "userFile":
      return documentTarget(resourceId);
    case "workspace":
      return category === "team"
        ? genericTarget({
            color: null,
            id: resourceId,
            kind: "team",
            name: teamTargetName,
          })
        : genericTarget({
            color: matterColor,
            id: resourceId,
            kind: "matter",
            name: matterName,
          });
    case "team":
      return genericTarget({
        color: null,
        id: resourceId,
        kind: "team",
        name: teamTargetName,
      });
    case "court":
      return genericTarget({
        color: null,
        id: resourceId,
        kind: "court",
        name: courtTargetName,
      });
    case "correspondence":
      return genericTarget({
        color: null,
        id: resourceId,
        kind: "correspondence",
        name: correspondenceSubjectSnapshot,
      });
    case "documentReviewRun":
      return runTarget("documentReviewRun", {
        entityId: reviewRunEntityMap.get(resourceId) ?? entityIdSnapshot,
        name: reviewDocumentNameSnapshot,
      });
    case "translationRun":
      return runTarget("translationRun", {
        entityId: entityIdSnapshot,
        name: entityDeletionRecorded ? entityNameSnapshot : null,
      });
    case "playbook":
      return genericTarget({
        color: null,
        id: resourceId,
        kind: "playbook",
        name: playbookName ?? entityNameSnapshot,
      });
    case "automation":
      return genericTarget({
        color: null,
        id: resourceId,
        kind: "automation",
        name: automationName,
      });
    default: {
      source satisfies never;
      return panic(`Unhandled source: ${String(source)}`);
    }
  }
};

type AbsentEntityTargetOptions = {
  category?: ActivityCategory;
  /** Its deletion is on record; otherwise the reader just cannot see it. */
  deleted: boolean;
  id: string;
  /** Kind recorded in the audit snapshot; the entity row itself is not read. */
  kindSnapshot?: string | null;
  mimeType?: string | null;
  name?: string | null;
};

const absentEntityKind = (
  category: ActivityCategory,
  kindSnapshot: string | null,
): EntityTargetKind => {
  if (isEntityKind(kindSnapshot)) {
    return kindSnapshot;
  }
  return category === "tasks" ? "task" : "document";
};

const absentEntityTarget = ({
  category = "documents",
  deleted,
  id,
  kindSnapshot = null,
  mimeType = null,
  name = null,
}: AbsentEntityTargetOptions): EntityTarget => ({
  color: null,
  deleted,
  encrypted: null,
  entityId: null,
  fieldId: null,
  hasThumbnail: false,
  id,
  kind: absentEntityKind(category, kindSnapshot),
  mimeType,
  // An entry may have kept the name of an item the reader cannot see.
  name: deleted ? name : null,
  pdfFileId: null,
  placeholder: null,
  propertyId: null,
});

const documentTarget = (id: string): EntityTarget =>
  absentEntityTarget({ deleted: false, id });

type GenericTargetOptions = {
  color: string | null;
  id: string;
  kind: Exclude<ActivityTarget["kind"], EntityTarget["kind"]>;
  name: string | null;
};

const genericTarget = ({
  color,
  id,
  kind,
  name,
}: GenericTargetOptions): ActivityTarget => ({
  color,
  deleted: false,
  encrypted: null,
  entityId: null,
  fieldId: null,
  hasThumbnail: false,
  id,
  kind,
  mimeType: null,
  name,
  pdfFileId: null,
  placeholder: null,
  propertyId: null,
});
