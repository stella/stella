import { panic, Result } from "better-result";
import { deepEquals } from "bun";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import {
  CLAUSE_VERSION_LIMIT_ERROR_CODE,
  RESOURCE_TYPE,
} from "@stll/api-contract";
import { CLAUSE_LANGUAGE_MAX_LENGTH } from "@stll/api-contract/limits";

import type { SafeDb } from "@/api/db/safe-db-types";
import { clauses, clauseVersions } from "@/api/db/schema";
import { clauseRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder, FieldDiffs } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  clauseBodySchema,
  clauseExpectedBodySchema,
} from "@/api/lib/clauses/body-schema";
import { validateClauseBodyDirectives } from "@/api/lib/clauses/clause-directives";
import { normalizeClauseBody } from "@/api/lib/clauses/types";
import type { ClauseBody } from "@/api/lib/clauses/types";
import {
  defaultVarcharSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { libraryEdit } from "@/api/lib/library/last-editor";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import { pickDefined } from "@/api/lib/pick-defined";
import { broadcastOrganizationResourceSetUpdated } from "@/api/lib/resource-realtime";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

import type { ClauseMetadata } from "./metadata";
import { normalizeClauseMetadata } from "./metadata";
import { updateSearchVector } from "./search-vector";

const updateClauseBodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  title: v.exactOptional(defaultVarcharSchema),
  categoryId: v.exactOptional(v.nullable(resourceIdSchema("clauseCategory"))),
  language: v.exactOptional(
    v.nullable(v.pipe(v.string(), v.maxLength(CLAUSE_LANGUAGE_MAX_LENGTH))),
  ),
  body: v.exactOptional(clauseBodySchema),
  expectedBody: v.exactOptional(clauseExpectedBodySchema),
  snapshotVersion: v.exactOptional(v.boolean()),
  description: v.exactOptional(
    v.nullable(v.pipe(v.string(), v.maxLength(2000))),
  ),
  usageNotes: v.exactOptional(
    v.nullable(v.pipe(v.string(), v.maxLength(2000))),
  ),
  metadata: v.exactOptional(
    v.nullable(v.pipe(v.record(v.string(), v.unknown()), v.maxEntries(64))),
  ),
});

const updateClauseParamsSchema = v.object({
  clauseId: resourceIdSchema("clause"),
});

type UpdateClauseBody = v.InferOutput<typeof updateClauseBodySchema>;

/**
 * Pure decision for whether an update should append a `clause_versions`
 * snapshot. Autosave (`snapshotVersion` falsy) never snapshots; an explicit
 * `snapshotVersion: true` snapshots unless the requested body is structurally identical
 * to the latest stored snapshot (a no-op snapshot would just duplicate the last
 * version). The head working-copy update is independent of this decision.
 */
export const planClauseVersionSnapshot = (args: {
  snapshotVersion: boolean | undefined;
  hasBody: boolean;
  bodyEqualsLatestSnapshot: boolean;
}): boolean => {
  if (args.snapshotVersion !== true || !args.hasBody) {
    return false;
  }
  return !args.bodyEqualsLatestSnapshot;
};

type UpdateClauseProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  clauseId: SafeId<"clause">;
  body: UpdateClauseBody;
  /** The person saving it, recorded as the clause's last editor. */
  editorId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
};

export const updateClauseHandler = async function* ({
  safeDb,
  organizationId,
  clauseId,
  body,
  editorId,
  recordAuditEvent,
}: UpdateClauseProps) {
  if (body.body !== undefined && body.snapshotVersion === true) {
    yield* validateClauseBodyDirectives(body.body);
  }

  const categoryId = body.categoryId;

  const updates: Partial<{
    title: string;
    categoryId: SafeId<"clauseCategory"> | null;
    language: string | null;
    body: ClauseBody;
    description: string | null;
    usageNotes: string | null;
    metadata: ClauseMetadata | null;
    currentVersion: number;
  }> = {
    ...pickDefined(body, [
      "title",
      "categoryId",
      "language",
      "description",
      "usageNotes",
    ]),
    ...(body.metadata === undefined
      ? {}
      : { metadata: normalizeClauseMetadata(body.metadata) ?? null }),
  };

  const updated = yield* Result.await(
    safeDb(async (tx) => {
      const [locked] = await tx
        .select()
        .from(clauses)
        .where(
          and(
            eq(clauses.id, clauseId),
            eq(clauses.organizationId, organizationId),
          ),
        )
        .for("update");
      if (!locked) {
        return { ok: false as const, reason: "missing" as const };
      }
      const conflict = enforceWritePrecondition({
        type: "updatedAt",
        field: "expectedUpdatedAt",
        resource: "Clause",
        expectedUpdatedAt: body.expectedUpdatedAt,
        storedUpdatedAt: locked.updatedAt,
        recovery: "editor",
      });
      if (conflict) {
        return { ok: false as const, reason: "stale" as const, conflict };
      }
      if (categoryId) {
        const category = await tx.query.clauseCategories.findFirst({
          where: {
            id: { eq: categoryId },
            organizationId: { eq: organizationId },
          },
          columns: { id: true },
        });
        if (!category) {
          return { ok: false as const, reason: "category_missing" as const };
        }
      }
      if (
        body.expectedBody !== undefined &&
        !deepEquals(
          normalizeClauseBody(locked.body),
          normalizeClauseBody(body.expectedBody),
        ) &&
        (body.body === undefined ||
          !deepEquals(
            normalizeClauseBody(locked.body),
            normalizeClauseBody(body.body),
          ))
      ) {
        return { ok: false as const, reason: "conflict" as const };
      }
      // Read history under the head lock so concurrent publications never
      // compute the same next version.
      let newVersion: number | null = null;
      if (
        body.body !== undefined &&
        !deepEquals(
          normalizeClauseBody(locked.body),
          normalizeClauseBody(body.body),
        )
      ) {
        updates.body = body.body;
      }
      if (body.snapshotVersion === true && body.body !== undefined) {
        const [published] = await tx
          .select({ body: clauseVersions.body })
          .from(clauseVersions)
          .where(
            and(
              eq(clauseVersions.clauseId, clauseId),
              eq(clauseVersions.version, locked.currentVersion),
              isNull(clauseVersions.kind),
              eq(clauseVersions.organizationId, organizationId),
            ),
          )
          .limit(1);
        const matchesPublished = (candidate: ClauseBody) =>
          published !== undefined &&
          deepEquals(
            normalizeClauseBody(published.body),
            normalizeClauseBody(candidate),
          );
        const shouldSnapshot = planClauseVersionSnapshot({
          snapshotVersion: body.snapshotVersion,
          hasBody: true,
          bodyEqualsLatestSnapshot: matchesPublished(body.body),
        });
        if (shouldSnapshot) {
          const versionCount = await tx.$count(
            clauseVersions,
            and(
              eq(clauseVersions.clauseId, clauseId),
              eq(clauseVersions.organizationId, organizationId),
              isNull(clauseVersions.kind),
            ),
          );
          if (versionCount >= LIMITS.clauseVersionsPerClause) {
            return { ok: false as const, reason: "limit" as const };
          }
          newVersion = locked.currentVersion + 1;
          updates.currentVersion = newVersion;
        }
      }

      // Publishing an autosaved body changes currentVersion even when the
      // working copy already matches. Decide whether this is a replay only
      // after planning the snapshot under the same lock.
      const changes = new Map<string, FieldDiffs[string]>();
      const current: Record<string, unknown> = locked;
      for (const [field, next] of Object.entries(updates)) {
        const previous = current[field];
        if (!deepEquals(previous, next)) {
          changes.set(field, { old: previous, new: next });
        }
      }
      if (changes.size === 0) {
        const { id, title, currentVersion, updatedAt } = locked;
        return {
          ok: true as const,
          row: {
            id,
            title,
            categoryId: locked.categoryId,
            currentVersion,
            updatedAt,
          },
          publishedVersion: false,
          renamed: false,
          searchSource: null,
        };
      }

      const [row] = await tx
        .update(clauses)
        .set({
          ...updates,
          // Clear the previous attribution even on rollback. Start assigning
          // authors only once every supported writer clears it on a body edit.
          ...(changes.has("body")
            ? {
                bodyUpdatedBy: null,
                bodyUpdatedAt: null,
              }
            : {}),
          ...libraryEdit(editorId),
        })
        .where(
          and(
            eq(clauses.id, clauseId),
            eq(clauses.organizationId, organizationId),
          ),
        )
        .returning({
          id: clauses.id,
          title: clauses.title,
          categoryId: clauses.categoryId,
          currentVersion: clauses.currentVersion,
          updatedAt: clauses.updatedAt,
        });

      if (newVersion !== null && body.body !== undefined) {
        await tx.insert(clauseVersions).values({
          id: createSafeId<"clauseVersion">(),
          organizationId,
          clauseId,
          version: newVersion,
          body: body.body,
        });
      }

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
        resourceId: clauseId,
        changes: Object.fromEntries(changes),
      });

      return {
        ok: true as const,
        row,
        publishedVersion: newVersion !== null,
        renamed: changes.has("title"),
        searchSource: {
          title: locked.title,
          description: locked.description,
          body: locked.body,
        },
      };
    }),
  );

  if (!updated.ok) {
    switch (updated.reason) {
      case "stale":
        return Result.err(updated.conflict);
      case "conflict":
        return Result.err(
          new HandlerError({
            status: 409,
            message:
              "Clause body changed. Reload the clause before saving again.",
          }),
        );
      case "missing":
        return Result.err(
          new HandlerError({ status: 404, message: "Clause not found" }),
        );
      case "category_missing":
        return Result.err(
          new HandlerError({ status: 404, message: "Category not found" }),
        );
      case "limit":
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Version limit reached for this clause",
            code: CLAUSE_VERSION_LIMIT_ERROR_CODE,
            retryable: false,
          }),
        );
      default: {
        updated satisfies never;
        panic("Unhandled clause update outcome");
      }
    }
  }

  const searchFieldsSupplied =
    body.title !== undefined ||
    body.description !== undefined ||
    body.body !== undefined;

  // Best-effort: if the search vector update fails the clause
  // is still persisted; it will be unsearchable until the next
  // update re-indexes it.
  if (updated.searchSource && searchFieldsSupplied) {
    const searchVectorResult = await updateSearchVector({
      safeDb,
      clauseId,
      title: body.title ?? updated.searchSource.title,
      description:
        body.description !== undefined
          ? body.description
          : updated.searchSource.description,
      body: body.body ?? updated.searchSource.body,
    });
    if (Result.isError(searchVectorResult)) {
      captureError(
        searchVectorResult.error,
        handlerErrorContext(
          "clauses.updateClauseHandler.searchVectorResult_error",
          { clauseId },
        ),
      );
    }
  }

  if (!updated.row) {
    panic("Failed to update clause");
  }

  // The config announces every update; a template shows the clause's title
  // and published versions only, so an autosave leaves its links alone.
  if (updated.renamed) {
    broadcastOrganizationResourceSetUpdated(
      organizationId,
      RESOURCE_TYPE.TEMPLATE_CLAUSE,
    );
  }
  if (updated.publishedVersion) {
    broadcastOrganizationResourceSetUpdated(
      organizationId,
      RESOURCE_TYPE.CLAUSE_VERSION,
    );
  }

  return Result.ok(updated.row);
};

const config = {
  effect: "write",
  contract: "replace",
  precondition: {
    type: "updatedAt",
    field: "expectedUpdatedAt",
  },
  description:
    "Change a clause's title, category, language, body, description, usage " +
    "notes, or metadata; only the fields you pass are written. By default a " +
    "new body is saved as the working copy without touching history. Pass " +
    "snapshotVersion true to also append a version snapshot and move the " +
    "current version forward: that is skipped when the body is identical to " +
    "the published snapshot, and refused when the clause is at its version " +
    "limit. Pass expectedBody from your last read to require the working " +
    "copy still matches; a changed body returns a conflict without writing.",
  permissions: { clause: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: clauseRealtimeUpdates,
  mcp: { type: "covered", by: "save_clause" },
  params: updateClauseParamsSchema,
  body: updateClauseBodySchema,
} satisfies HandlerConfig;

const updateClause = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, params, body, recordAuditEvent }) {
    return yield* updateClauseHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      clauseId: params.clauseId,
      body,
      editorId: user.id,
      recordAuditEvent,
    });
  },
);

export default updateClause;
