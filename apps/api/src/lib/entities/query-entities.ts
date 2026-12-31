import { panic, Result } from "better-result";
import {
  and,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type * as v from "valibot";

import type {
  AgendaItemWireFields,
  AiCellSettlement,
  EntityFind,
  OcrExportStatus,
} from "@stll/api-contract";
import { PROPERTY_SORT_KINDS } from "@stll/api-contract";
import type { EntityContextReference } from "@stll/api-contract/entity-reference";
import { ENTITY_VIEW_ROW_KIND } from "@stll/api-contract/entity-views";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { pushEach } from "@stll/collections";
import type { ConditionNode } from "@stll/conditions";

import { member, user } from "@/api/db/auth-schema";
import {
  entityContextId,
  entityContextReference,
} from "@/api/db/entity-feature-policies";
import { allOf, anyOf } from "@/api/db/predicates";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  cellMetadata,
  desktopEditSessions,
  documentProcessingRuns,
  type DocumentProcessingStatus,
  entities,
  entityVersions,
  extractedContent,
  fields,
  properties,
  searchDocuments,
  taskAssignees,
  workspaces,
} from "@/api/db/schema";
import type {
  CellMetadata,
  CellOverride,
  EntityKind,
  FieldContent,
} from "@/api/db/schema-validators";
import type { Transaction } from "@/api/db/types";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import {
  parsePgTimestampCursorValue,
  pgTimestampCursorBoundary,
  pgTimestampCursorValue,
} from "@/api/lib/db-pagination";
import { liveDesktopEditSessionPredicates } from "@/api/lib/desktop-edit-session-predicates";
import { isValidDateCursorValue } from "@/api/lib/entities/cursor-validation";
import { getCurrentVersionProcessingStatuses } from "@/api/lib/entities/document-processing-status";
import {
  type EntityQueryScope,
  entityQueryScopeCondition,
} from "@/api/lib/entities/query-scope";
import type { entityReadPageBodySchema } from "@/api/lib/entities/query-window-schema";
import {
  entityWindowUnionSource,
  WINDOW_BUILTIN_COLUMNS,
  windowRowKindColumn,
} from "@/api/lib/entities/signal-window-rows";
import {
  decodeEntitiesWindowCursor,
  encodeEntitiesWindowCursor,
  type EntitiesWindowCursorValue,
  type EntitiesWindowCursorValues,
  ENTITY_SORTABLE_FIELD_VALUE_MAX_LENGTH,
  readGeneratedCursorValues,
} from "@/api/lib/entities/window-cursor";
import {
  AGENDA_ITEM_KIND,
  AGENDA_ITEM_SOURCE,
} from "@/api/lib/entity-constants";
import {
  buildFilterConditions,
  buildFindConditions,
  type BuiltinColumns,
  createdByNameSortExpr,
  displayedNameExpr,
  ENTITY_BUILTIN_COLUMNS,
  propertySortValues,
} from "@/api/lib/entity-filters";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { escapeLike } from "@/api/lib/escape-like";
import { activeCellOverride } from "@/api/lib/fields/cell-override";
import { LIMITS } from "@/api/lib/limits";
import { createCursorPage } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import {
  brandPersistedEntityId,
  brandPersistedSignalId,
} from "@/api/lib/safe-id-boundaries";
import { typedPgArray } from "@/api/lib/search/sql";
import type { ViewSort } from "@/api/lib/views-schema";

export const ENTITY_LIST_TEXT_MAX_LENGTH = 512;

type QueryEntitiesFieldMode = "full" | "visible";

type CellMetadataFlagProvenanceResult = {
  addedBy: string;
  addedAt: string;
  addedByName: string | null;
  addedByImage: string | null;
};

type CellLockProvenanceResult = NonNullable<CellMetadata["lockProvenance"]> & {
  lockedByName: string | null;
  lockedByImage: string | null;
};

type QueryEntityAssignee = {
  userId: string;
  name: string | null;
  image: string | null;
};

/**
 * A person's value over a machine one, as a table shows it: the machine value
 * and when its run settled, who replaced it last and why. Citations of the
 * machine value stay server-side (they are restored with it), so a table read
 * does not carry them for every edited cell.
 */
type CellOverrideResult = {
  machine: {
    content: CellOverride["machine"]["content"];
    settledAt: string;
  };
  editedBy: string;
  editedByName: string | null;
  editedByImage: string | null;
  editedAt: string;
  reason: string | null;
};

type CellMetadataResult = Omit<
  CellMetadata,
  "flagProvenance" | "lockProvenance" | "override"
> & {
  flagProvenance?: Record<string, CellMetadataFlagProvenanceResult>;
  lockProvenance?: CellLockProvenanceResult;
  override?: CellOverrideResult;
};

export type QueryEntityResult = AgendaItemWireFields & {
  entityId: string;
  workspaceId: string;
  workspaceName: string;
  workspaceColor: string | null;
  kind: EntityKind;
  name: string | null;
  parentId: string | null;
  parentReference?: EntityContextReference;
  createdAt: string;
  createdBy: string | null;
  createdByUserId: string | null;
  createdByImage: string | null;
  createdByDeletedAt: string | null;
  version: number;
  /**
   * The document reference frozen onto the current version, or null when that
   * version predates the matter's reference. Per version, not per matter: a
   * matter can hold a reference while an older version carries none, and only
   * a version that carries one can be served as a reference copy.
   */
  currentVersionReference: string | null;
  updatedAt: string | null;
  status: string | null;
  priority: string | null;
  listItemType: string | null;
  readOnly: boolean;
  sortOrder: string | null;
  activeEditBy: { name: string; image: string | null; isMe: boolean } | null;
  processingStatus?: DocumentProcessingStatus | null;
  fields: {
    id: string;
    propertyId: string;
    entityId: string;
    content: FieldContent & { truncated?: true };
    aiSettlement?: AiCellSettlement | null;
    /**
     * Text lands with the projection; the searchable PDF is a separate stored
     * derivative that can still be retrying or permanently failed.
     */
    ocrExportStatus?: OcrExportStatus;
  }[];
  cellMetadata: {
    propertyId: string;
    metadata: CellMetadataResult;
  }[];
  assignees: QueryEntityAssignee[];
};

/**
 * Where the window's rows come from: stored entities only, or entities UNION
 * ALL the caller's visible signals (the Inbox), each behind its own access
 * predicate.
 */
type EntityWindowSource =
  | { type: "entities" }
  | {
      type: "entities-and-signals";
      /** The signal list's access and view predicate, from the signals slice. */
      signalConditions: SQL;
    };

/** A signal row's entity-shaped values, as the filters and sorts saw them. */
type SignalWindowProjection = {
  kind: string | null;
  status: string | null;
  agendaKind: string | null;
  dueDate: string | null;
};

/** One window row in order, before hydration. */
type EntityWindowRow =
  | {
      kind: typeof ENTITY_VIEW_ROW_KIND.ENTITY;
      id: SafeId<"entity">;
      cursorValues: EntitiesWindowCursorValues;
    }
  | {
      kind: typeof ENTITY_VIEW_ROW_KIND.SIGNAL;
      id: SafeId<"signal">;
      cursorValues: EntitiesWindowCursorValues;
      projection: SignalWindowProjection;
    };

type QueryEntitiesProps = {
  safeDb: SafeDb;
  scope: EntityQueryScope;
  currentUserId: string;
  currentOrganizationId: SafeId<"organization">;
  filters: ConditionNode[];
  sorts: ViewSort[];
  search?: string | undefined;
  find?: EntityFind | undefined;
  cursor?: EntitiesWindowCursorValues | null | undefined;
  limit: number;
  fieldMode: QueryEntitiesFieldMode;
  textMode: "full" | "preview";
  fieldIds: SafeId<"property">[];
  excludedKinds?: EntityKind[];
  previewableForAi?: boolean;
  extraConditions?: SQL[];
  /**
   * Conditions on stored entities only, applied inside the entity branch so
   * they never reach signal rows (the Inbox lifecycle slice of tasks).
   */
  entityConditions?: SQL[];
  source?: EntityWindowSource;
  // Off by default: the assignees join runs for every caller of
  // queryEntities, most of which never render an assignee. Only the callers
  // that actually need the fan-out (the kanban assignee sub-group's window
  // request) opt in.
  includeAssignees?: boolean;
};

const organizationMemberIdsSubquery = (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  aliasName: string,
) =>
  tx
    .select({ userId: member.userId })
    .from(member)
    .where(eq(member.organizationId, organizationId))
    .groupBy(member.userId)
    .as(aliasName);

type VersionScopedRow = {
  entityVersionId: string;
};

const groupByEntityVersionId = <TRow extends VersionScopedRow>(
  rows: TRow[],
) => {
  const byVersionId = new Map<string, TRow[]>();
  for (const row of rows) {
    const list = byVersionId.get(row.entityVersionId);
    if (list) {
      list.push(row);
    } else {
      byVersionId.set(row.entityVersionId, [row]);
    }
  }
  return byVersionId;
};

const getCellMetadataActorIds = (
  rows: { metadata: CellMetadata }[],
): string[] => {
  const userIds = new Set<string>();
  for (const row of rows) {
    for (const provenance of Object.values(row.metadata.flagProvenance ?? {})) {
      userIds.add(provenance.addedBy);
    }
    if (row.metadata.lockProvenance) {
      userIds.add(row.metadata.lockProvenance.lockedBy);
    }
    if (row.metadata.override) {
      userIds.add(row.metadata.override.editedBy);
    }
  }
  return [...userIds];
};

type CellMetadataActor = {
  id: string;
  name: string | null;
  image: string | null;
};

const enrichCellOverride = (
  override: CellOverride,
  actorMap: Map<string, CellMetadataActor>,
): CellOverrideResult => {
  const editor = actorMap.get(override.editedBy);
  return {
    machine: {
      content: override.machine.content,
      settledAt: override.machine.settlement.settledAt,
    },
    editedBy: override.editedBy,
    editedByName: editor?.name ?? null,
    editedByImage: editor?.image ?? null,
    editedAt: override.editedAt,
    reason: override.reason,
  };
};

type EnrichCellMetadataArgs = {
  metadata: CellMetadata;
  actorMap: Map<string, CellMetadataActor>;
  /** The cell's current settlement; a settled cell's stored override is stale. */
  aiSettlement: AiCellSettlement | null | undefined;
};

const enrichCellMetadata = ({
  metadata,
  actorMap,
  aiSettlement,
}: EnrichCellMetadataArgs): CellMetadataResult => {
  const override = activeCellOverride({ metadata, aiSettlement });
  const provenanceEntries = Object.entries(metadata.flagProvenance ?? {});
  const lockActor = metadata.lockProvenance
    ? actorMap.get(metadata.lockProvenance.lockedBy)
    : undefined;
  const lockProvenance = metadata.lockProvenance
    ? {
        ...metadata.lockProvenance,
        lockedByName: lockActor?.name ?? null,
        lockedByImage: lockActor?.image ?? null,
      }
    : undefined;

  return {
    version: metadata.version,
    manualFlags: metadata.manualFlags,
    ...(provenanceEntries.length > 0 && {
      flagProvenance: Object.fromEntries(
        provenanceEntries.map(([flag, provenance]) => {
          const actor = actorMap.get(provenance.addedBy);
          return [
            flag,
            {
              ...provenance,
              addedByName: actor?.name ?? null,
              addedByImage: actor?.image ?? null,
            },
          ];
        }),
      ),
    }),
    ...(metadata.locked === true && { locked: true }),
    ...(lockProvenance && { lockProvenance }),
    ...(override && { override: enrichCellOverride(override, actorMap) }),
  };
};

const buildCellMetadataPredicates = ({
  fieldIds,
  fieldMode,
  idFilter,
}: {
  fieldIds: SafeId<"property">[];
  fieldMode: QueryEntitiesFieldMode;
  idFilter: SQL;
}) => {
  const predicates = [
    eq(cellMetadata.entityVersionId, entities.currentVersionId),
    eq(cellMetadata.workspaceId, entities.workspaceId),
    idFilter,
  ];
  if (fieldMode !== "visible") {
    return predicates;
  }

  const uniqueFieldIds = [...new Set(fieldIds)];
  if (uniqueFieldIds.length === 0) {
    predicates.push(sql`false`);
    return predicates;
  }

  predicates.push(inArray(cellMetadata.propertyId, uniqueFieldIds));
  return predicates;
};

type SortValueType = "date" | "number" | "string" | "timestamp";
type SortDirection = "asc" | "desc";

type EntitySortKey = {
  expr: SQL;
  cursorExpr: SQL;
  direction: SortDirection;
  type: SortValueType;
};

const HIGH_TEXT_SENTINEL = "\uffff";
const LOW_DATE_SENTINEL = "0001-01-01";
const HIGH_DATE_SENTINEL = "9999-12-31";
const LOW_TIMESTAMP_SENTINEL = new Date("0001-01-01T00:00:00.000Z");

const orderSortKey = ({ direction, expr }: EntitySortKey): SQL =>
  direction === "desc" ? sql`${expr} DESC` : sql`${expr} ASC`;

const timestampCursorExpr = (expr: SQL): SQL => pgTimestampCursorValue(expr);

const textSortKey = ({
  direction,
  expr,
}: {
  direction: SortDirection;
  expr: SQL;
}): EntitySortKey => ({
  expr,
  cursorExpr: expr,
  direction,
  type: "string",
});

const numberSortKey = ({
  direction,
  expr,
}: {
  direction: SortDirection;
  expr: SQL;
}): EntitySortKey => ({
  expr,
  cursorExpr: expr,
  direction,
  type: "number",
});

const defaultNullableTextSortKey = ({
  direction,
  expr,
}: {
  direction: SortDirection;
  expr: SQL;
}): EntitySortKey =>
  textSortKey({
    direction,
    expr: sql`COALESCE(${expr}, ${HIGH_TEXT_SENTINEL})`,
  });

const legacyNullableTextSortKey = ({
  direction,
  expr,
}: {
  direction: SortDirection;
  expr: SQL;
}): EntitySortKey =>
  textSortKey({
    direction,
    expr: sql`COALESCE(${expr}, '')`,
  });

const timestampSortKey = ({
  direction,
  expr,
}: {
  direction: SortDirection;
  expr: SQL;
}): EntitySortKey => ({
  expr,
  cursorExpr: timestampCursorExpr(expr),
  direction,
  type: "timestamp",
});

const dateSortKey = ({
  direction,
  expr,
}: {
  direction: SortDirection;
  expr: SQL;
}): EntitySortKey => ({
  expr,
  cursorExpr: expr,
  direction,
  type: "date",
});

/**
 * How a property column orders, keyed by property id. A sort on a property
 * that is not here (deleted since the view saved it) orders by text, where
 * every row reads as empty.
 */
type PropertySortKinds = ReadonlyMap<string, PropertySortKind>;

type PropertySortKind =
  (typeof PROPERTY_SORT_KINDS)[keyof typeof PROPERTY_SORT_KINDS];

// Past either end of every amount a JS number holds exactly, so a row with no
// number sorts after the rest in both directions and its cursor round-trips.
const MISSING_NUMBER_SORT_VALUE = Number.MAX_SAFE_INTEGER;

/**
 * The keys a custom property sort contributes: the same currency, number and
 * text values the calendar orders by (`propertySortValues`), with NULLs
 * replaced by direction-aware sentinels because keyset cursors cannot compare
 * NULL. A missing currency or number sorts last; a missing text keeps its
 * empty-string slot. Non-number columns skip the first two keys, which would
 * be NULL on every row.
 */
const propertySortKeys = ({
  desc,
  kind,
  propertyId,
}: {
  desc: boolean;
  kind: PropertySortKind;
  propertyId: string;
}): EntitySortKey[] => {
  const direction: SortDirection = desc ? "desc" : "asc";
  const { currency, number, text } = propertySortValues(propertyId);
  const textKey = legacyNullableTextSortKey({
    direction,
    expr: sql`left(${text}, ${ENTITY_SORTABLE_FIELD_VALUE_MAX_LENGTH})`,
  });
  if (kind !== "number") {
    return [textKey];
  }
  return [
    textSortKey({
      direction,
      expr: desc
        ? sql`COALESCE(${currency}, '')`
        : sql`COALESCE(${currency}, ${HIGH_TEXT_SENTINEL})`,
    }),
    numberSortKey({
      direction,
      expr: sql`COALESCE(${number}, ${
        desc ? -MISSING_NUMBER_SORT_VALUE : MISSING_NUMBER_SORT_VALUE
      })`,
    }),
    textKey,
  ];
};

const internalSortKey = (
  {
    desc,
    propertyId,
  }: {
    desc: boolean;
    propertyId: string;
  },
  organizationId: SafeId<"organization">,
): EntitySortKey | null => {
  const direction: SortDirection = desc ? "desc" : "asc";
  switch (propertyId) {
    case "_name":
      return textSortKey({ direction, expr: displayedNameExpr() });
    case "_created-by":
      return defaultNullableTextSortKey({
        direction,
        expr: createdByNameSortExpr(organizationId),
      });
    case "_created-at":
      return timestampSortKey({ direction, expr: sql`${entities.createdAt}` });
    case "_activity-at":
      return timestampSortKey({
        direction,
        expr: sql`COALESCE(${entities.updatedAt}, ${entities.createdAt})`,
      });
    case "_updated-at":
      return timestampSortKey({
        direction,
        expr: sql`COALESCE(${entities.updatedAt}, ${LOW_TIMESTAMP_SENTINEL})`,
      });
    case "_status":
      return textSortKey({
        direction,
        expr: desc
          ? sql`COALESCE(${entities.status}, '')`
          : sql`COALESCE(${entities.status}, ${HIGH_TEXT_SENTINEL})`,
      });
    case "_priority":
      return textSortKey({
        direction,
        expr: desc
          ? sql`COALESCE(${entities.priority}, '')`
          : sql`COALESCE(${entities.priority}, ${HIGH_TEXT_SENTINEL})`,
      });
    case "_due-date":
      return dateSortKey({
        direction,
        expr: desc
          ? sql`COALESCE(${entities.dueDate}, ${LOW_DATE_SENTINEL})`
          : sql`COALESCE(${entities.dueDate}, ${HIGH_DATE_SENTINEL})`,
      });
    case "_version":
      return numberSortKey({
        direction,
        expr: sql`(
          SELECT COUNT(*) FROM ${entityVersions}
          WHERE ${entityVersions.entityId} = ${entities.id}
            AND ${entityVersions.deletedAt} IS NULL
        )`,
      });
    case "_kind":
      return textSortKey({ direction, expr: sql`${entities.kind}` });
    default:
      return null;
  }
};

const buildViewSortKeys = (
  sorts: readonly ViewSort[],
  organizationId: SafeId<"organization">,
  propertySortKinds: PropertySortKinds,
): EntitySortKey[] => {
  if (sorts.length === 0) {
    return [
      timestampSortKey({ direction: "asc", expr: sql`${entities.createdAt}` }),
    ];
  }

  const keys: EntitySortKey[] = [];
  for (const sort of sorts) {
    const internal = internalSortKey(sort, organizationId);
    if (internal) {
      keys.push(internal);
      continue;
    }

    pushEach(
      keys,
      propertySortKeys({
        desc: sort.desc,
        kind: propertySortKinds.get(sort.propertyId) ?? "text",
        propertyId: sort.propertyId,
      }),
    );
  }
  return keys;
};

const buildSearchSortKeys = (search: string | undefined): EntitySortKey[] => {
  const trimmed = search?.trim() ?? "";
  if (!trimmed) {
    return [];
  }

  const titleExpr = sql`(
    SELECT sd.title
    FROM ${searchDocuments} sd
    WHERE sd.entity_id = ${entities.id}
    LIMIT 1
  )`;
  const normalizedTitle = sql`lower(${titleExpr})`;
  const normalizedSearch = trimmed.toLowerCase();

  return [
    numberSortKey({
      direction: "asc",
      expr: sql`CASE
        WHEN ${normalizedTitle} = ${normalizedSearch} THEN 0
        WHEN ${normalizedTitle} LIKE ${`${escapeLike(normalizedSearch)}%`} THEN 1
        WHEN strpos(${normalizedTitle}, ${normalizedSearch}) > 0 THEN 2
        ELSE 3
      END`,
    }),
    numberSortKey({
      direction: "asc",
      expr: sql`strpos(${normalizedTitle}, ${normalizedSearch})`,
    }),
    numberSortKey({
      direction: "asc",
      expr: sql`length(${titleExpr})`,
    }),
  ];
};

// Ids are unique per table, not across the union: the row kind settles the
// order first, so the cursor stays total when both kinds share a page.
const sourceTiebreakKeys = (source: EntityWindowSource): EntitySortKey[] => {
  switch (source.type) {
    case "entities":
      return [];
    case "entities-and-signals":
      return [textSortKey({ direction: "asc", expr: windowRowKindColumn })];
    default: {
      source satisfies never;
      return panic(`Unhandled window source: ${String(source)}`);
    }
  }
};

const sourceBuiltinColumns = (source: EntityWindowSource): BuiltinColumns => {
  switch (source.type) {
    case "entities":
      return ENTITY_BUILTIN_COLUMNS;
    case "entities-and-signals":
      return WINDOW_BUILTIN_COLUMNS;
    default: {
      source satisfies never;
      return panic(`Unhandled window source: ${String(source)}`);
    }
  }
};

const buildSortKeys = ({
  organizationId,
  propertySortKinds,
  search,
  sorts,
  source = { type: "entities" },
}: {
  organizationId: SafeId<"organization">;
  propertySortKinds: PropertySortKinds;
  search?: string | undefined;
  sorts: readonly ViewSort[];
  source?: EntityWindowSource;
}): EntitySortKey[] => [
  ...buildSearchSortKeys(search),
  ...buildViewSortKeys(sorts, organizationId, propertySortKinds),
  ...sourceTiebreakKeys(source),
  textSortKey({ direction: "asc", expr: sql`${entities.id}` }),
];

export const buildEntitySortExpressions = ({
  organizationId,
  propertySortKinds,
  search,
  sorts,
}: {
  organizationId: SafeId<"organization">;
  propertySortKinds: PropertySortKinds;
  search?: string | undefined;
  sorts: readonly ViewSort[];
}): SQL[] =>
  buildSortKeys({ organizationId, propertySortKinds, search, sorts }).map(
    orderSortKey,
  );

/** The sort kind of each custom property a view sorts by. */
const readPropertySortKinds = async ({
  organizationId,
  safeDb,
  sorts,
}: {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  sorts: readonly ViewSort[];
}): Promise<Result<PropertySortKinds, SafeDbError>> => {
  const propertyIds = sorts
    .filter((sort) => internalSortKey(sort, organizationId) === null)
    .map((sort) => sort.propertyId);
  if (propertyIds.length === 0) {
    return Result.ok(new Map());
  }
  const rows = await safeDb((tx) =>
    tx
      .select({ id: properties.id, content: properties.content })
      .from(properties)
      .where(sql`${properties.id} = ANY(${typedPgArray(propertyIds, "uuid")})`),
  );
  if (Result.isError(rows)) {
    return Result.err(rows.error);
  }
  return Result.ok(
    new Map(
      rows.value.map((row) => [row.id, PROPERTY_SORT_KINDS[row.content.type]]),
    ),
  );
};

const parseCursorValue = (
  key: EntitySortKey,
  value: EntitiesWindowCursorValue,
): number | string | null => {
  switch (key.type) {
    case "string":
      return typeof value === "string" ? value : null;
    case "date":
      return typeof value === "string" && isValidDateCursorValue(value)
        ? value
        : null;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    case "timestamp": {
      if (typeof value !== "string") {
        return null;
      }
      return parsePgTimestampCursorValue(value) === null ? null : value;
    }
    default: {
      key.type satisfies never;
      return panic(`Unhandled type: ${String(key.type)}`);
    }
  }
};

const cursorValueSql = (key: EntitySortKey, value: number | string): SQL => {
  if (key.type === "timestamp") {
    const timestamp = parsePgTimestampCursorValue(value);
    if (timestamp === null) {
      return panic("Validated timestamp cursor did not parse");
    }
    return pgTimestampCursorBoundary(timestamp);
  }

  return sql`${value}`;
};

const invalidCursor = () =>
  new HandlerError({ status: 400, message: "Invalid cursor" });

const buildCursorCondition = ({
  cursor,
  sortKeys,
}: {
  cursor: EntitiesWindowCursorValues | null | undefined;
  sortKeys: readonly EntitySortKey[];
}): Result<SQL | null, HandlerError> => {
  if (!cursor) {
    return Result.ok(null);
  }

  if (cursor.length !== sortKeys.length) {
    return Result.err(invalidCursor());
  }

  const parsedValues = sortKeys.map((key, index) =>
    parseCursorValue(key, cursor[index] ?? null),
  );
  if (parsedValues.some((value) => value === null)) {
    return Result.err(invalidCursor());
  }

  const branches: SQL[] = [];
  for (let index = 0; index < sortKeys.length; index++) {
    const key = sortKeys[index];
    const value = parsedValues[index];
    if (!key || value === null || value === undefined) {
      return Result.err(invalidCursor());
    }

    const prefix: SQL[] = [];
    for (let prefixIndex = 0; prefixIndex < index; prefixIndex++) {
      const prefixKey = sortKeys[prefixIndex];
      const prefixValue = parsedValues[prefixIndex];
      if (!prefixKey || prefixValue === null || prefixValue === undefined) {
        return Result.err(invalidCursor());
      }
      prefix.push(
        sql`${prefixKey.expr} = ${cursorValueSql(prefixKey, prefixValue)}`,
      );
    }

    const comparison =
      key.direction === "asc"
        ? sql`${key.expr} > ${cursorValueSql(key, value)}`
        : sql`${key.expr} < ${cursorValueSql(key, value)}`;
    branches.push(allOf([...prefix, comparison]) ?? comparison);
  }

  return Result.ok(anyOf(branches) ?? null);
};

type SelectWindowRowsOptions = {
  safeDb: SafeDb;
  source: EntityWindowSource;
  entityAccess: SQL;
  rowConditions: SQL[];
  cursorValuesExpr: SQL<EntitiesWindowCursorValues>;
  sortExpressions: SQL[];
  limit: number;
};

/**
 * Phase 1: the ordered ids of one window. With signals, the row source is the
 * `entities`-named union, so `rowConditions` (filters, find, cursor) and the
 * sort keys compile against it unchanged while each branch keeps its own
 * access predicate inside.
 */
const selectWindowRows = async ({
  safeDb,
  source,
  entityAccess,
  rowConditions,
  cursorValuesExpr,
  sortExpressions,
  limit,
}: SelectWindowRowsOptions): Promise<
  Result<EntityWindowRow[], SafeDbError>
> => {
  switch (source.type) {
    case "entities": {
      const rows = await safeDb((tx) =>
        tx
          .select({ cursorValues: cursorValuesExpr, id: entities.id })
          .from(entities)
          .where(allOf([entityAccess, ...rowConditions]))
          .orderBy(() => [...sortExpressions])
          .limit(limit),
      );
      return Result.isError(rows)
        ? Result.err(rows.error)
        : Result.ok(
            rows.value.map((row) => ({
              kind: ENTITY_VIEW_ROW_KIND.ENTITY,
              id: row.id,
              cursorValues: readGeneratedCursorValues(row.cursorValues),
            })),
          );
    }
    case "entities-and-signals": {
      const rows = await safeDb((tx) =>
        tx
          .select({
            cursorValues: cursorValuesExpr,
            rowKind: sql<string>`${windowRowKindColumn}`,
            id: sql<string>`${entities.id}`,
            kind: sql<string | null>`${entities.kind}`,
            status: sql<string | null>`${entities.status}`,
            agendaKind: sql<string | null>`${entities.agendaKind}`,
            dueDate: sql<string | null>`${entities.dueDate}::text`,
          })
          .from(
            entityWindowUnionSource({
              entityConditions: entityAccess,
              signalConditions: source.signalConditions,
            }),
          )
          .where(allOf(rowConditions))
          .orderBy(() => [...sortExpressions])
          .limit(limit),
      );
      if (Result.isError(rows)) {
        return Result.err(rows.error);
      }
      return Result.ok(
        rows.value.map(({ rowKind, id, cursorValues, ...projection }) => {
          switch (rowKind) {
            case ENTITY_VIEW_ROW_KIND.ENTITY:
              return {
                kind: ENTITY_VIEW_ROW_KIND.ENTITY,
                id: brandPersistedEntityId(id),
                cursorValues: readGeneratedCursorValues(cursorValues),
              };
            case ENTITY_VIEW_ROW_KIND.SIGNAL:
              return {
                kind: ENTITY_VIEW_ROW_KIND.SIGNAL,
                id: brandPersistedSignalId(id),
                cursorValues: readGeneratedCursorValues(cursorValues),
                projection,
              };
            default:
              return panic(`Unknown window row kind: ${rowKind}`);
          }
        }),
      );
    }
    default: {
      source satisfies never;
      return panic(`Unhandled window source: ${String(source)}`);
    }
  }
};

const queryEntitiesGenerator = async function* ({
  safeDb,
  scope,
  currentUserId,
  currentOrganizationId,
  filters,
  sorts,
  search,
  find,
  cursor,
  limit,
  fieldMode,
  textMode,
  fieldIds,
  excludedKinds = [],
  previewableForAi = false,
  extraConditions = [],
  entityConditions = [],
  source = { type: "entities" },
  includeAssignees = false,
}: QueryEntitiesProps) {
  const workspaceCondition = entityQueryScopeCondition(
    scope,
    entities.workspaceId,
  );
  const filterConditions = buildFilterConditions(
    filters,
    sourceBuiltinColumns(source),
  );
  const searchConditions = buildSearchConditions({
    search,
    organizationId: currentOrganizationId,
  });
  const kindConditions =
    excludedKinds.length > 0 ? [notInArray(entities.kind, excludedKinds)] : [];
  const previewableConditions = previewableForAi
    ? [buildAIPreviewableEntityCondition()]
    : [];
  const rowConditions = [
    ...filterConditions,
    ...searchConditions,
    ...buildFindConditions({ find, scope }),
    ...kindConditions,
    ...previewableConditions,
    ...extraConditions,
  ];
  const entityAccess = allOf([workspaceCondition, ...entityConditions]);
  const propertySortKinds = yield* Result.await(
    readPropertySortKinds({
      organizationId: currentOrganizationId,
      safeDb,
      sorts,
    }),
  );
  const sortKeys = buildSortKeys({
    organizationId: currentOrganizationId,
    propertySortKinds,
    search,
    sorts,
    source,
  });
  const cursorConditionResult = buildCursorCondition({ cursor, sortKeys });
  if (Result.isError(cursorConditionResult)) {
    return Result.err(cursorConditionResult.error);
  }
  const cursorConditions =
    cursorConditionResult.value === null ? [] : [cursorConditionResult.value];
  const sortExpressions = sortKeys.map(orderSortKey);
  const cursorValuesExpr = sql<EntitiesWindowCursorValues>`jsonb_build_array(${sql.join(
    sortKeys.map((key) => key.cursorExpr),
    sql`, `,
  )})`;

  const windowRows = yield* Result.await(
    selectWindowRows({
      safeDb,
      source,
      entityAccess: entityAccess ?? panic("Entity window access is empty"),
      rowConditions: [...rowConditions, ...cursorConditions],
      cursorValuesExpr,
      sortExpressions,
      limit,
    }),
  );

  const pageIds = windowRows.flatMap((row) =>
    row.kind === ENTITY_VIEW_ROW_KIND.ENTITY ? [row.id] : [],
  );
  const cursorValuesByEntityId = new Map<string, EntitiesWindowCursorValues>(
    windowRows.map((row) => [row.id, row.cursorValues]),
  );

  if (pageIds.length === 0) {
    return Result.ok({
      cursorValuesByEntityId,
      windowRows,
      entities: [],
    });
  }

  // Phase 2: Fetch entity metadata and the requested field payloads.
  const idFilter = inArray(entities.id, pageIds);

  const sessionEditor = alias(user, "session_editor");
  const fieldPredicates = [
    eq(fields.entityVersionId, entities.currentVersionId),
    eq(fields.workspaceId, entities.workspaceId),
    idFilter,
    workspaceCondition,
  ];
  if (fieldMode === "visible") {
    const uniqueFieldIds = [...new Set(fieldIds)];
    const fileFieldCondition = sql`${fields.content}->>'type' = 'file'`;
    if (uniqueFieldIds.length === 0) {
      fieldPredicates.push(fileFieldCondition);
    } else {
      const visibleFieldCondition = or(
        fileFieldCondition,
        inArray(fields.propertyId, uniqueFieldIds),
      );
      if (visibleFieldCondition) {
        fieldPredicates.push(visibleFieldCondition);
      }
    }
  }
  const cellMetadataPredicates = buildCellMetadataPredicates({
    fieldIds,
    fieldMode,
    idFilter,
  });
  cellMetadataPredicates.push(workspaceCondition);

  const [
    entityRowsResult,
    versionCountsResult,
    fieldRowsResult,
    cellMetadataRowsResult,
    activeSessionsResult,
    assigneeRowsResult,
    processingStatusesResult,
  ] = await Promise.all([
    safeDb((tx) => {
      const createdByMembers = organizationMemberIdsSubquery(
        tx,
        currentOrganizationId,
        "created_by_members",
      );
      return (
        tx
          .select({
            id: entities.id,
            workspaceId: entities.workspaceId,
            workspaceName: workspaces.name,
            workspaceColor: workspaces.color,
            kind: entities.kind,
            name: entities.name,
            parentId: entityContextId(entities.parentId),
            parentReference: entityContextReference(entities.parentId),
            currentVersionId: entities.currentVersionId,
            currentVersionReference: entityVersions.stamp,
            createdAt: entities.createdAt,
            updatedAt: entities.updatedAt,
            // Author display falls back to email when the user hasn't set
            // a display name (Better Auth's notNull `name` allows empty
            // strings, so passwordless email signups land with `name=''`).
            // Without this coalesce the Author column renders blank for
            // those users.
            createdByName: sql<
              string | null
            >`coalesce(nullif(trim(${user.name}), ''), ${user.email})`,
            createdByUserId: user.id,
            createdByImage: user.image,
            createdByDeletedAt: user.deletedAt,
            status: entities.status,
            priority: entities.priority,
            listItemType: entities.listItemType,
            dueDate: entities.dueDate,
            agendaKind: entities.agendaKind,
            startAt: entities.startAt,
            endAt: entities.endAt,
            occurredAt: entities.occurredAt,
            remindAt: entities.remindAt,
            allDay: entities.allDay,
            timeZone: entities.timeZone,
            location: entities.location,
            onlineMeetingUrl: entities.onlineMeetingUrl,
            availability: entities.availability,
            sensitivity: entities.sensitivity,
            organizer: entities.organizer,
            attendees: entities.attendees,
            recurrence: entities.recurrence,
            agendaSource: entities.agendaSource,
            externalSource: entities.externalSource,
            externalId: entities.externalId,
            externalChangeKey: entities.externalChangeKey,
            externalICalUid: entities.externalICalUid,
            readOnly: entities.readOnly,
            sortOrder: entities.sortOrder,
          })
          .from(entities)
          .innerJoin(workspaces, eq(workspaces.id, entities.workspaceId))
          // The current version's reference rides the row the page already
          // reads: one join on the entity's own version pointer, never a query
          // per row.
          .leftJoin(
            entityVersions,
            and(
              eq(entityVersions.id, entities.currentVersionId),
              eq(entityVersions.workspaceId, entities.workspaceId),
            ),
          )
          .leftJoin(
            createdByMembers,
            eq(entities.createdBy, createdByMembers.userId),
          )
          .leftJoin(
            user,
            or(
              eq(createdByMembers.userId, user.id),
              and(eq(entities.createdBy, user.id), isNotNull(user.deletedAt)),
            ),
          )
          .where(and(idFilter, workspaceCondition))
      );
    }),
    safeDb((tx) =>
      tx
        .select({
          entityId: entityVersions.entityId,
          versionCount: count(),
        })
        .from(entityVersions)
        .where(
          and(
            inArray(entityVersions.entityId, pageIds),
            entityQueryScopeCondition(scope, entityVersions.workspaceId),
            isNull(entityVersions.deletedAt),
          ),
        )
        .groupBy(entityVersions.entityId),
    ),
    safeDb((tx) =>
      tx
        .select({
          entityVersionId: fields.entityVersionId,
          id: fields.id,
          propertyId: fields.propertyId,
          aiSettlement: fields.aiSettlement,
          content:
            textMode === "preview"
              ? sql<FieldContent & { truncated?: true }>`CASE
            WHEN ${fields.content}->>'type' = 'text'
              AND length(${fields.content}->>'value') > ${ENTITY_LIST_TEXT_MAX_LENGTH}
            THEN ${fields.content} || jsonb_build_object(
              'value', left(${fields.content}->>'value', ${ENTITY_LIST_TEXT_MAX_LENGTH}),
              'truncated', true
            )
            ELSE ${fields.content}
          END`
              : fields.content,
          // The run that produced the projection also wrote the searchable
          // PDF before it succeeded, so its terminal state is the derivative's
          // readiness: a retrying or failed run still serves text only.
          ocrExportStatus: sql<OcrExportStatus>`CASE
            WHEN ${extractedContent.ocrRunId} IS NULL THEN 'unavailable'
            WHEN ${documentProcessingRuns.status} = 'succeeded' THEN 'text-and-pdf'
            ELSE 'text'
          END`,
        })
        .from(fields)
        .innerJoin(entities, allOf(fieldPredicates))
        .leftJoin(
          extractedContent,
          and(
            eq(extractedContent.entityId, entities.id),
            eq(extractedContent.workspaceId, entities.workspaceId),
            eq(extractedContent.sourceEntityVersionId, fields.entityVersionId),
            eq(extractedContent.sourceFieldId, fields.id),
            isNotNull(extractedContent.ocrRunId),
          ),
        )
        .leftJoin(
          documentProcessingRuns,
          and(
            eq(documentProcessingRuns.id, extractedContent.ocrRunId),
            eq(documentProcessingRuns.workspaceId, entities.workspaceId),
          ),
        ),
    ),
    safeDb((tx) =>
      tx
        .select({
          entityVersionId: cellMetadata.entityVersionId,
          propertyId: cellMetadata.propertyId,
          metadata: cellMetadata.metadata,
        })
        .from(cellMetadata)
        .innerJoin(entities, allOf(cellMetadataPredicates)),
    ),
    safeDb((tx) => {
      const sessionEditorMembers = organizationMemberIdsSubquery(
        tx,
        currentOrganizationId,
        "session_editor_members",
      );

      return (
        tx
          .selectDistinctOn([desktopEditSessions.entityId], {
            entityId: desktopEditSessions.entityId,
            createdBy: desktopEditSessions.createdBy,
            editorName: sessionEditor.name,
            editorImage: sessionEditor.image,
          })
          .from(desktopEditSessions)
          .innerJoin(
            sessionEditorMembers,
            eq(desktopEditSessions.createdBy, sessionEditorMembers.userId),
          )
          .innerJoin(
            sessionEditor,
            eq(sessionEditorMembers.userId, sessionEditor.id),
          )
          .where(
            allOf([
              // Keep the tenant boundary in this read even though pageIds
              // originate from a workspace-scoped entity query and SafeDb
              // enforces RLS. It also makes the matching index usable.
              entityQueryScopeCondition(scope, desktopEditSessions.workspaceId),
              inArray(desktopEditSessions.entityId, pageIds),
              ...liveDesktopEditSessionPredicates(new Date()),
            ]),
          )
          // DISTINCT ON selects the oldest live session per entity, matching
          // the prior globally-createdAt-ordered Map behavior. `id` settles
          // equal timestamps deterministically.
          .orderBy(
            desktopEditSessions.entityId,
            desktopEditSessions.createdAt,
            desktopEditSessions.id,
          )
          .limit(pageIds.length)
      );
    }),
    includeAssignees
      ? safeDb((tx) =>
          tx
            .select({
              entityId: taskAssignees.entityId,
              userId: taskAssignees.userId,
              // Same fallback as the Author column: Better Auth allows an
              // empty `name`, so passwordless email signups need the email
              // fallback to avoid a blank assignee label.
              name: sql<
                string | null
              >`coalesce(nullif(trim(${user.name}), ''), ${user.email})`,
              image: user.image,
            })
            .from(taskAssignees)
            .innerJoin(
              member,
              and(
                eq(member.userId, taskAssignees.userId),
                eq(member.organizationId, currentOrganizationId),
              ),
            )
            .innerJoin(user, eq(taskAssignees.userId, user.id))
            .where(
              and(
                inArray(taskAssignees.entityId, pageIds),
                entityQueryScopeCondition(scope, taskAssignees.workspaceId),
              ),
            ),
        )
      : Promise.resolve(Result.ok([])),
    safeDb(
      async (tx) => await getCurrentVersionProcessingStatuses(tx, pageIds),
    ),
  ]);

  const entityRows = yield* entityRowsResult;
  const versionCounts = yield* versionCountsResult;
  const fieldRows = yield* fieldRowsResult;
  const cellMetadataRows = yield* cellMetadataRowsResult;
  const activeSessions = yield* activeSessionsResult;
  const assigneeRows = yield* assigneeRowsResult;
  const processingStatuses = yield* processingStatusesResult;
  const cellMetadataActorIds = getCellMetadataActorIds(cellMetadataRows);
  const cellMetadataActors =
    cellMetadataActorIds.length > 0
      ? yield* Result.await(
          safeDb((tx) => {
            const actorMembers = tx
              .select({ userId: member.userId })
              .from(member)
              .where(
                and(
                  eq(member.organizationId, currentOrganizationId),
                  inArray(member.userId, cellMetadataActorIds),
                ),
              )
              .groupBy(member.userId)
              .as("cell_metadata_actor_members");

            return tx
              .select({
                id: user.id,
                name: sql<
                  string | null
                >`coalesce(nullif(trim(${user.name}), ''), ${user.email})`,
                image: user.image,
              })
              .from(actorMembers)
              .innerJoin(user, eq(actorMembers.userId, user.id));
          }),
        )
      : [];
  const cellMetadataActorMap = new Map(
    cellMetadataActors.map((actor) => [actor.id, actor]),
  );

  const versionCountMap = new Map(
    versionCounts.map((v) => [v.entityId, v.versionCount]),
  );

  const activeEditMap = new Map(
    activeSessions.map((session) => [
      session.entityId,
      {
        name: session.editorName,
        image: session.editorImage,
        isMe: session.createdBy === currentUserId,
      },
    ]),
  );

  const fieldsByVersionId = groupByEntityVersionId(fieldRows);
  const cellMetadataByVersionId = groupByEntityVersionId(cellMetadataRows);

  const assigneesByEntityId = new Map<string, QueryEntityAssignee[]>();
  for (const row of assigneeRows) {
    const existing = assigneesByEntityId.get(row.entityId);
    const assignee: QueryEntityAssignee = {
      userId: row.userId,
      name: row.name,
      image: row.image,
    };
    if (existing) {
      existing.push(assignee);
    } else {
      assigneesByEntityId.set(row.entityId, [assignee]);
    }
  }

  const entityMap = new Map(entityRows.map((e) => [e.id, e]));

  const result: QueryEntityResult[] = [];
  for (const id of pageIds) {
    const entity = entityMap.get(id);
    if (!entity) {
      continue;
    }

    const versionId = entity.currentVersionId;
    if (!versionId) {
      panic("Entity has no currentVersion");
    }

    const storedFields = fieldsByVersionId.get(versionId);
    const entityFields = arrayOrEmpty(storedFields);
    const storedCellMetadata = cellMetadataByVersionId.get(versionId);
    const entityCellMetadata = arrayOrEmpty(storedCellMetadata);

    result.push({
      entityId: entity.id,
      workspaceId: entity.workspaceId,
      workspaceName: entity.workspaceName,
      workspaceColor: entity.workspaceColor,
      kind: entity.kind,
      name: entity.name,
      parentId: entity.parentId,
      parentReference: entity.parentReference,
      createdAt: entity.createdAt.toISOString(),
      createdBy: entity.createdByName ?? null,
      createdByUserId: entity.createdByUserId ?? null,
      createdByImage: entity.createdByImage ?? null,
      createdByDeletedAt: entity.createdByDeletedAt?.toISOString() ?? null,
      version: versionCountMap.get(entity.id) ?? 0,
      currentVersionReference: entity.currentVersionReference,
      updatedAt: entity.updatedAt?.toISOString() ?? null,
      status: entity.status,
      priority: entity.priority,
      listItemType: entity.listItemType,
      dueDate: entity.dueDate,
      agendaKind: entity.agendaKind ?? AGENDA_ITEM_KIND.TASK,
      startAt: entity.startAt?.toISOString() ?? null,
      endAt: entity.endAt?.toISOString() ?? null,
      occurredAt: entity.occurredAt?.toISOString() ?? null,
      remindAt: entity.remindAt?.toISOString() ?? null,
      allDay: entity.allDay,
      timeZone: entity.timeZone,
      location: entity.location,
      onlineMeetingUrl: entity.onlineMeetingUrl,
      availability: entity.availability,
      sensitivity: entity.sensitivity,
      organizer: entity.organizer,
      attendees: entity.attendees,
      recurrence: entity.recurrence,
      agendaSource: entity.agendaSource ?? AGENDA_ITEM_SOURCE.MANUAL,
      externalSource: entity.externalSource,
      externalId: entity.externalId,
      externalChangeKey: entity.externalChangeKey,
      externalICalUid: entity.externalICalUid,
      readOnly: entity.readOnly,
      sortOrder: entity.sortOrder,
      activeEditBy: activeEditMap.get(entity.id) ?? null,
      processingStatus: processingStatuses.get(entity.id) ?? null,
      fields: entityFields.map((field) => ({
        id: field.id,
        propertyId: field.propertyId,
        entityId: entity.id,
        content: field.content,
        aiSettlement: field.aiSettlement,
        ocrExportStatus: field.ocrExportStatus,
      })),
      cellMetadata: entityCellMetadata.map((entry) => ({
        propertyId: entry.propertyId,
        metadata: enrichCellMetadata({
          metadata: entry.metadata,
          actorMap: cellMetadataActorMap,
          aiSettlement: entityFields.find(
            (field) => field.propertyId === entry.propertyId,
          )?.aiSettlement,
        }),
      })),
      assignees: arrayOrEmpty(assigneesByEntityId.get(entity.id)),
    });
  }

  return Result.ok({
    cursorValuesByEntityId,
    windowRows,
    entities: result,
  });
};

const buildSearchConditions = ({
  search,
  organizationId,
}: {
  search?: string | undefined;
  organizationId: SafeId<"organization">;
}): SQL[] => {
  const trimmed = search?.trim() ?? "";
  if (!trimmed) {
    return [];
  }

  return [
    // sql-perf-allow: bounded by search_documents primary-key probe (sd.entity_id = entities.id) within the scoped entity query
    sql`EXISTS (
      SELECT 1 FROM ${searchDocuments} sd
      WHERE sd.entity_id = ${entities.id}
        AND sd.organization_id = ${organizationId}
        AND sd.workspace_id = ${entities.workspaceId}
        AND sd.title ILIKE ${`%${escapeLike(trimmed)}%`}
    )`,
  ];
};

const buildAIPreviewableEntityCondition = (): SQL => sql`EXISTS (
    SELECT 1
    FROM ${fields}
    WHERE ${fields.entityVersionId} = ${entities.currentVersionId}
      AND ${fields.content}->>'type' = 'file'
      AND (
        ${fields.content}->>'mimeType' = ${PDF_MIME_TYPE}
        OR ${fields.content}->>'pdfFileId' IS NOT NULL
      )
  )`;

export const queryEntities = async (props: QueryEntitiesProps) =>
  await Result.gen(() => queryEntitiesGenerator(props));

type QueryEntityCursorPageOptions = {
  cursor: string | undefined;
  limit: number | undefined;
  query: Omit<QueryEntitiesProps, "cursor" | "limit">;
  queryEntitiesImpl: typeof queryEntities;
};

const queryEntityCursorPage = async ({
  cursor,
  limit: requestedLimit,
  query,
  queryEntitiesImpl,
}: QueryEntityCursorPageOptions) =>
  await Result.gen(async function* () {
    const cursorResult = decodeEntitiesWindowCursor(cursor);
    if (Result.isError(cursorResult)) {
      return Result.err(cursorResult.error);
    }
    const limit = normalizeTenantPageLimit(
      requestedLimit ?? LIMITS.entitiesPageSizeDefault,
    );
    const result = yield* Result.await(
      queryEntitiesImpl({
        ...query,
        cursor: cursorResult.value,
        limit: limit + 1,
      }),
    );
    return Result.ok(
      createCursorPage({
        rows: result.entities,
        limit,
        cursorForItem: (item) =>
          encodeEntitiesWindowCursor(
            result.cursorValuesByEntityId.get(item.entityId) ??
              panic("Missing cursor values for entity page item"),
          ),
      }),
    );
  });

type QueryMatterEntityCursorPageOptions = Pick<
  QueryEntitiesProps,
  | "safeDb"
  | "currentUserId"
  | "currentOrganizationId"
  | "excludedKinds"
  | "previewableForAi"
> & {
  workspaceId: SafeId<"workspace">;
  body: v.InferOutput<typeof entityReadPageBodySchema>;
  queryEntitiesImpl: typeof queryEntities;
};

/** The shared read-page contract for matter listings and filesystem pages. */
export const queryMatterEntityCursorPage = async ({
  body,
  workspaceId,
  safeDb,
  currentUserId,
  currentOrganizationId,
  excludedKinds,
  previewableForAi,
  queryEntitiesImpl,
}: QueryMatterEntityCursorPageOptions) =>
  await queryEntityCursorPage({
    cursor: body.cursor,
    limit: body.limit,
    queryEntitiesImpl,
    query: {
      textMode: "preview",
      safeDb,
      scope: { type: "matter", workspaceId },
      currentUserId,
      currentOrganizationId,
      filters: arrayOrEmpty(body.filters),
      sorts: arrayOrEmpty(body.sorts),
      ...(body.search !== undefined && { search: body.search }),
      fieldMode: body.fieldMode ?? "visible",
      fieldIds: arrayOrEmpty(body.fieldIds),
      ...(excludedKinds === undefined ? {} : { excludedKinds }),
      ...(previewableForAi === undefined ? {} : { previewableForAi }),
    },
  });
