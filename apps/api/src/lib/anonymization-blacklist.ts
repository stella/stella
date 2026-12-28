import { panic, Result } from "better-result";
import type { SQL } from "drizzle-orm";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import * as v from "valibot";

import type { GazetteerEntry } from "@stll/anonymize";
import {
  type ChatAnonEntityLabel,
  DEFAULT_CHAT_ANON_ENTITY_LABELS,
} from "@stll/anonymize-chat";
import {
  anonymizationTermKey,
  normalizeAnonymizationTerm,
} from "@stll/api-contract/anonymization-term";

import type { SafeDbError, ScopedDb } from "@/api/db/safe-db-types";
import { anonymizationBlacklistEntries } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { loadOrganizationAnonymizationTermsForWrite } from "@/api/lib/anonymization-write-cap";
import { arrayOrEmpty } from "@/api/lib/array";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { boundedAll } from "@/api/lib/db/bounded-all";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import { brandPersistedWorkspaceId } from "@/api/lib/safe-id-boundaries";

/** The labels a term can be stored under: the kinds the pipeline detects. */
export const anonymizationTermLabelSchema = v.pipe(
  v.picklist(DEFAULT_CHAT_ANON_ENTITY_LABELS),
  v.description("What kind of value the term is; misc when none fits"),
);

export type AnonymizationBlacklistEntryInput = {
  canonical: string;
  enabled?: boolean | undefined;
  label: ChatAnonEntityLabel;
  variants?: string[] | undefined;
};

const normalizeTerm = (value: string): string => value.trim();

const normalizeVariants = (variants: readonly string[]): string[] => {
  const normalized = new Set<string>();

  for (const variant of variants) {
    const value = normalizeTerm(variant);
    if (value.length > 0) {
      normalized.add(value);
    }
  }

  return [...normalized];
};

export const normalizeAnonymizationBlacklistEntry = ({
  canonical,
  enabled,
  label,
  variants,
}: AnonymizationBlacklistEntryInput) => ({
  canonical: normalizeAnonymizationTerm(canonical),
  enabled: enabled ?? true,
  label,
  variants: normalizeVariants(arrayOrEmpty(variants)),
});

type NormalizedAnonymizationBlacklistEntry = ReturnType<
  typeof normalizeAnonymizationBlacklistEntry
>;

export const normalizeAnonymizationBlacklistEntries = (
  entries: AnonymizationBlacklistEntryInput[],
) => {
  const seenCanonical = new Set<string>();
  const normalized = [];

  for (const entry of entries) {
    const next = normalizeAnonymizationBlacklistEntry(entry);
    if (next.canonical.length === 0) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Anonymization blacklist terms cannot be blank",
        }),
      );
    }

    const key = anonymizationTermKey(next.canonical);

    if (seenCanonical.has(key)) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Duplicate anonymization blacklist term",
        }),
      );
    }

    seenCanonical.add(key);
    normalized.push(next);
  }

  return Result.ok(normalized);
};

const TERM_UNIQUE_INDEXES = [
  "anonymization_blacklist_entries_org_canonical_uidx",
  "anonymization_blacklist_entries_ws_canonical_uidx",
] as const;

/**
 * The unique indexes compare with the database's lower case, which can match
 * two terms whose keys differ here (a Greek final sigma, for one).
 */
export const anonymizationTermWriteError = (error: SafeDbError) =>
  TERM_UNIQUE_INDEXES.some((index) =>
    isPgConstraintError(error, PG_ERROR.UNIQUE_VIOLATION, index),
  )
    ? new HandlerError({
        status: 409,
        code: "anonymization_term_conflict",
        message: "A term matches another entry in a different spelling",
        hint: "Leave that term out, or remove the other entry first.",
      })
    : error;

type ChangeOrganizationAnonymizationBlacklistOptions = {
  add: readonly NormalizedAnonymizationBlacklistEntry[];
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  remove: readonly string[];
  tx: Transaction;
  userId: SafeId<"user">;
};

type ChangeOrganizationAnonymizationBlacklistResult =
  | { type: "changed"; added: number; removed: number; total: number }
  | { type: "full"; adding: number; total: number };

/**
 * Apply one change to an organization's firm-wide always-mask list: the terms
 * to remove go first, then the terms to add. The change names only its own
 * terms, so two administrators who started from the same list both keep what
 * they added.
 *
 * A term already on the list is left as it is, and a term that is already
 * gone is no error, so repeating a change whose reply was lost is safe. A
 * term named on both sides is rewritten in place: its row keeps its id,
 * `createdBy` and `createdAt`.
 *
 * Every read and write here is confined to org-wide rows
 * (`workspace_id IS NULL`). Matter-scoped terms created from the inspector
 * live in the same table and must be neither visible to nor deletable by the
 * firm-wide settings page. `setWhere` repeats the tenant scope the delete
 * carries, so the upsert can reach nothing outside this organization's
 * org-wide set even if an id from elsewhere reached it.
 */
export const changeOrganizationAnonymizationBlacklist = async ({
  add,
  organizationId,
  recordAuditEvent,
  remove,
  tx,
  userId,
}: ChangeOrganizationAnonymizationBlacklistOptions): Promise<ChangeOrganizationAnonymizationBlacklistResult> => {
  // Locks the org-wide set for the rest of this transaction, so the cap
  // decision below counts every committed sibling change.
  const existingRows = await loadOrganizationAnonymizationTermsForWrite(
    tx,
    organizationId,
  );

  const removeKeys = new Set(remove.map(anonymizationTermKey));
  const addKeys = new Set(
    add.map(({ canonical }) => anonymizationTermKey(canonical)),
  );
  const keptKeys = new Set<string>();
  const rewrittenIds = new Map<string, (typeof existingRows)[number]["id"]>();
  const idsToDelete: (typeof existingRows)[number]["id"][] = [];
  let removed = 0;
  for (const row of existingRows) {
    const key = anonymizationTermKey(row.canonical);
    if (!removeKeys.has(key)) {
      keptKeys.add(key);
      continue;
    }
    removed += 1;
    if (addKeys.has(key) && !rewrittenIds.has(key)) {
      rewrittenIds.set(key, row.id);
      continue;
    }
    idsToDelete.push(row.id);
  }
  const entries = add.filter(
    ({ canonical }) => !keptKeys.has(anonymizationTermKey(canonical)),
  );

  const total = existingRows.length - removed + entries.length;
  // A list above the cap still takes removals: they are its way back down.
  if (
    entries.length > 0 &&
    total > LIMITS.anonymizationBlacklistEntriesPerOrganization
  ) {
    return {
      type: "full",
      adding: entries.length,
      total: existingRows.length - removed,
    };
  }

  if (entries.length === 0 && removed === 0) {
    return { type: "changed", added: 0, removed, total };
  }

  const rows = entries.map((entry) => ({
    id:
      rewrittenIds.get(anonymizationTermKey(entry.canonical)) ??
      createSafeId<"anonymizationBlacklistEntry">(),
    organizationId,
    label: entry.label,
    canonical: entry.canonical,
    variants: entry.variants,
    enabled: entry.enabled,
    createdBy: userId,
    updatedBy: userId,
  }));

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: organizationId,
    // Counts only: the terms stay hidden, and the log outlives their removal.
    metadata: {
      field: "anonymizationBlacklist",
      addedCount: rows.length,
      deletedCount: removed,
      entryCount: total,
    },
  });

  if (idsToDelete.length > 0) {
    await tx
      .delete(anonymizationBlacklistEntries)
      .where(
        and(
          eq(anonymizationBlacklistEntries.organizationId, organizationId),
          isNull(anonymizationBlacklistEntries.workspaceId),
          inArray(anonymizationBlacklistEntries.id, idsToDelete),
        ),
      );
  }

  if (rows.length === 0) {
    return { type: "changed", added: 0, removed, total };
  }

  const now = new Date();
  await tx
    .insert(anonymizationBlacklistEntries)
    .values(rows)
    .onConflictDoUpdate({
      target: anonymizationBlacklistEntries.id,
      set: {
        label: sql`excluded.label`,
        canonical: sql`excluded.canonical`,
        variants: sql`excluded.variants`,
        enabled: sql`excluded.enabled`,
        updatedBy: sql`excluded.updated_by`,
        updatedAt: now,
      },
      setWhere: sql`${anonymizationBlacklistEntries.organizationId} = ${organizationId}
        AND ${anonymizationBlacklistEntries.workspaceId} IS NULL`,
    });

  return { type: "changed", added: entries.length, removed, total };
};

/**
 * The gazetteer is the union of the firm-wide catalog and the terms of every
 * workspace the read names, each capped on its own write path, so the caps
 * add up. A workspace-less load reads only the org-wide half and stays well
 * under the single-workspace bound.
 */
const gazetteerEntryBound = (workspaceCount: number): number =>
  LIMITS.anonymizationBlacklistEntriesPerOrganization +
  LIMITS.anonymizationBlacklistEntriesPerWorkspace * workspaceCount;

const GAZETTEER_ENTRY_INVARIANT =
  "LIMITS.anonymizationBlacklistEntriesPerOrganization + LIMITS.anonymizationBlacklistEntriesPerWorkspace per workspace the read names, enforced by the anonymization write-cap helpers";

/**
 * Which tier of the catalog a load reads:
 *   - `workspace`: the union of org-wide entries (workspace_id IS
 *     NULL — the firm default catalog) and that workspace's own terms.
 *   - `organization`: the org-wide half alone.
 *
 * A required discriminated field rather than an optional
 * `workspaceId`, so reading only the firm-wide half is always a stated
 * choice: a caller holding a workspace that omitted it would otherwise
 * redact against the narrower term set without saying so.
 */
export type AnonymizationGazetteerScope =
  | { type: "organization" }
  | { type: "workspace"; workspaceId: SafeId<"workspace"> };

type GazetteerRow = {
  canonical: string;
  createdAt: Date;
  id: SafeId<"anonymizationBlacklistEntry">;
  label: string;
  variants: string[];
  workspaceId: SafeId<"workspace"> | null;
};

const selectGazetteerRows = async ({
  max,
  organizationId,
  tx,
  workspaceMatch,
}: {
  max: number;
  organizationId: SafeId<"organization">;
  tx: Transaction;
  workspaceMatch: SQL | undefined;
}): Promise<GazetteerRow[]> =>
  await boundedAll({
    invariant: GAZETTEER_ENTRY_INVARIANT,
    max,
    table: "anonymization_blacklist_entries",
    query: (limit) =>
      tx
        .select({
          canonical: anonymizationBlacklistEntries.canonical,
          id: anonymizationBlacklistEntries.id,
          label: anonymizationBlacklistEntries.label,
          variants: anonymizationBlacklistEntries.variants,
          createdAt: anonymizationBlacklistEntries.createdAt,
          workspaceId: anonymizationBlacklistEntries.workspaceId,
        })
        .from(anonymizationBlacklistEntries)
        .where(
          and(
            eq(anonymizationBlacklistEntries.organizationId, organizationId),
            eq(anonymizationBlacklistEntries.enabled, true),
            workspaceMatch,
          ),
        )
        .orderBy(asc(anonymizationBlacklistEntries.canonical))
        .limit(limit),
  });

const toGazetteerEntry = (
  row: GazetteerRow,
  organizationId: SafeId<"organization">,
): GazetteerEntry => ({
  id: row.id,
  canonical: row.canonical,
  label: row.label,
  variants: row.variants,
  workspaceId: row.workspaceId ?? organizationId,
  createdAt: row.createdAt.getTime(),
  source: "manual",
});

export const loadAnonymizationGazetteerEntries = async ({
  organizationId,
  scope,
  scopedDb,
}: {
  organizationId: SafeId<"organization">;
  scope: AnonymizationGazetteerScope;
  scopedDb: ScopedDb;
}) => {
  const workspaceMatch =
    scope.type === "workspace"
      ? or(
          isNull(anonymizationBlacklistEntries.workspaceId),
          eq(anonymizationBlacklistEntries.workspaceId, scope.workspaceId),
        )
      : isNull(anonymizationBlacklistEntries.workspaceId);

  const rows = await scopedDb(
    async (tx) =>
      await selectGazetteerRows({
        max: gazetteerEntryBound(1),
        organizationId,
        tx,
        workspaceMatch,
      }),
  );

  return rows.map((row) => toGazetteerEntry(row, organizationId));
};

/**
 * The same catalog as {@link loadAnonymizationGazetteerEntries}, resolved for
 * a whole set of workspaces in one read: the org-wide half plus each named
 * workspace's own terms, grouped back per workspace.
 *
 * A caller anonymizing several workspaces in one payload would otherwise
 * issue this read once per workspace. The returned map has an entry for every
 * requested id, so a lookup that misses is a bug rather than a workspace with
 * no terms.
 */
export const loadAnonymizationGazetteerEntriesByWorkspace = async ({
  organizationId,
  scopedDb,
  workspaceIds,
}: {
  organizationId: SafeId<"organization">;
  scopedDb: ScopedDb;
  /**
   * Plain strings at the seam, like the allowlist loader's `scopeId`: the MCP
   * egress pipeline groups by the `workspaceId` its handlers attributed to
   * each field. An id equal to `organizationId` is the org-wide scope
   * (`AnonymizationGazetteerScope`'s "organization" branch) and matches no
   * workspace row, so it is served the firm-wide half alone.
   */
  workspaceIds: readonly string[];
}): Promise<Map<string, GazetteerEntry[]>> => {
  const requestedIds = [...new Set(workspaceIds)];
  const scopedIds = requestedIds
    .filter((scopeId) => scopeId !== organizationId)
    .map(brandPersistedWorkspaceId);
  const workspaceMatch =
    scopedIds.length > 0
      ? or(
          isNull(anonymizationBlacklistEntries.workspaceId),
          inArray(anonymizationBlacklistEntries.workspaceId, scopedIds),
        )
      : isNull(anonymizationBlacklistEntries.workspaceId);

  const rows = await scopedDb(
    async (tx) =>
      await selectGazetteerRows({
        max: gazetteerEntryBound(scopedIds.length),
        organizationId,
        tx,
        workspaceMatch,
      }),
  );

  const byWorkspace = new Map<string, GazetteerEntry[]>(
    requestedIds.map((scopeId) => [scopeId, []]),
  );
  // Rows arrive in canonical order; appending them in that order to every
  // workspace they belong to reproduces each single-scope read exactly,
  // org-wide terms interleaved with the workspace's own.
  for (const row of rows) {
    const entry = toGazetteerEntry(row, organizationId);
    if (row.workspaceId === null) {
      for (const entries of byWorkspace.values()) {
        entries.push(entry);
      }
      continue;
    }

    const entries = byWorkspace.get(row.workspaceId);
    if (entries === undefined) {
      return panic(
        "Gazetteer row outside the requested workspace set; the read predicate and the grouping disagree",
        { table: "anonymization_blacklist_entries" },
      );
    }
    entries.push(entry);
  }

  return byWorkspace;
};

// Org-wide custom regex rules belong here once @stll/anonymize exposes a
// safe first-class custom regex detector API.
