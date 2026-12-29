import { panic, Result } from "better-result";
import { deepEquals } from "bun";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { CLAUSE_VERSION_LIMIT_ERROR_CODE } from "@stll/api-contract";

import { clauses, clauseVersions } from "@/api/db/schema";
import { clauseVersionRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { clauseExpectedBodySchema } from "@/api/lib/clauses/body-schema";
import { inspectLegacyClauseDirectives } from "@/api/lib/clauses/clause-directives";
import { normalizeClauseBody } from "@/api/lib/clauses/types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { libraryEdit } from "@/api/lib/library/last-editor";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

import { updateSearchVector } from "../search-vector";

const restoreClauseVersionParamsSchema = v.object({
  clauseId: resourceIdSchema("clause"),
  versionId: resourceIdSchema("clauseVersion"),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Restore a stored clause version by copying its body onto the clause as " +
    "a new version. History is append-only: the older versions stay and the " +
    "version number moves forward rather than back. The body is read " +
    "server-side from the version id, never supplied by the caller. Refused " +
    "when the clause is at its version limit. Optionally pass expectedBody " +
    "from your last read to require the head still matches before restoring.",
  permissions: { clause: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: clauseVersionRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: restoreClauseVersionParamsSchema,
  body: v.optional(
    v.object({ expectedBody: v.optional(clauseExpectedBodySchema) }),
  ),
} satisfies HandlerConfig;

type RestorePlan = { type: "at-limit" } | { type: "ok"; newVersion: number };

/**
 * Pure restore decision: refuse when the clause is at the version cap,
 * otherwise the restored body lands as `currentVersion + 1`. Restoring
 * always writes a new version (it never reuses the source version's
 * number), so the head moves forward and history stays append-only.
 */
export const planClauseVersionRestore = (args: {
  currentVersion: number;
  versionCount: number;
}): RestorePlan => {
  if (args.versionCount >= LIMITS.clauseVersionsPerClause) {
    return { type: "at-limit" };
  }
  return { type: "ok", newVersion: args.currentVersion + 1 };
};

/**
 * Restore a stored clause version: copy that version's snapshot body
 * onto the clause head as a NEW version, never mutating history. The
 * snapshot body is resolved server-side from the ID after the ownership
 * check; the client never supplies the body. Audited as a clause update.
 */
const restoreClauseVersion = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, params, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const { clauseId, versionId } = params;

    const updated = yield* Result.await(
      safeDb(async (tx) => {
        // Lock the clause row, then read the source version, recompute the next
        // version, and re-run the limit check under the lock. Concurrent
        // restores (or a restore racing the explicit snapshot path in
        // update.ts) serialize here, so the second request sees the first's
        // committed insert: it cannot reuse the same (clauseId, version) or
        // push the clause past the cap.
        const [locked] = await tx
          .select({
            currentVersion: clauses.currentVersion,
            body: clauses.body,
          })
          .from(clauses)
          .where(
            and(
              eq(clauses.id, clauseId),
              eq(clauses.organizationId, organizationId),
            ),
          )
          .for("update");
        if (!locked) {
          return { ok: false as const, reason: "clause-not-found" as const };
        }

        const [clauseMeta, version] = await Promise.all([
          tx.query.clauses.findFirst({
            where: {
              id: { eq: clauseId },
              organizationId: { eq: organizationId },
            },
            columns: { title: true, description: true },
          }),
          tx.query.clauseVersions.findFirst({
            where: {
              id: { eq: versionId },
              kind: { isNull: true },
              clauseId: { eq: clauseId },
              organizationId: { eq: organizationId },
            },
            columns: { id: true, version: true, body: true },
          }),
        ]);
        if (!clauseMeta) {
          return { ok: false as const, reason: "clause-not-found" as const };
        }
        if (!version) {
          return { ok: false as const, reason: "version-not-found" as const };
        }

        const restoredBody = version.body;
        const warning = inspectLegacyClauseDirectives(restoredBody, {
          clauseName: clauseMeta.title,
          version: version.version,
          clauseId,
        });

        if (
          body?.expectedBody !== undefined &&
          !deepEquals(
            normalizeClauseBody(locked.body),
            normalizeClauseBody(body.expectedBody),
          )
        ) {
          return { ok: false as const, reason: "conflict" as const };
        }

        const versionCount = await tx.$count(
          clauseVersions,
          and(
            eq(clauseVersions.clauseId, clauseId),
            eq(clauseVersions.organizationId, organizationId),
            isNull(clauseVersions.kind),
          ),
        );

        const plan = planClauseVersionRestore({
          currentVersion: locked.currentVersion,
          versionCount,
        });
        if (plan.type === "at-limit") {
          return { ok: false as const, reason: "limit" as const };
        }

        const newVersion = plan.newVersion;

        const [row] = await tx
          .update(clauses)
          .set({
            body: restoredBody,
            bodyUpdatedAt: null,
            bodyUpdatedBy: null,
            currentVersion: newVersion,
            ...libraryEdit(user.id),
          })
          .where(
            and(
              eq(clauses.id, clauseId),
              eq(clauses.organizationId, organizationId),
            ),
          )
          .returning({
            id: clauses.id,
            currentVersion: clauses.currentVersion,
            updatedAt: clauses.updatedAt,
            body: clauses.body,
          });

        await tx.insert(clauseVersions).values({
          id: createSafeId<"clauseVersion">(),
          organizationId,
          clauseId,
          version: newVersion,
          body: restoredBody,
        });

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
          resourceId: clauseId,
          changes: {
            currentVersion: {
              old: locked.currentVersion,
              new: newVersion,
            },
            restoredFromVersion: {
              old: null,
              new: version.version,
            },
          },
        });

        return {
          ok: true as const,
          row,
          clauseTitle: clauseMeta.title,
          clauseDescription: clauseMeta.description,
          restoredBody,
          warning,
        };
      }),
    );

    if (!updated.ok) {
      if (updated.reason === "conflict") {
        return Result.err(
          new HandlerError({
            status: 409,
            message: "Clause body changed. Reload the clause before restoring.",
          }),
        );
      }
      if (updated.reason === "clause-not-found") {
        return Result.err(
          new HandlerError({ status: 404, message: "Clause not found" }),
        );
      }
      if (updated.reason === "version-not-found") {
        return Result.err(
          new HandlerError({ status: 404, message: "Version not found" }),
        );
      }
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Version limit reached for this clause",
          code: CLAUSE_VERSION_LIMIT_ERROR_CODE,
          retryable: false,
        }),
      );
    }

    if (!updated.row) {
      panic("Failed to restore clause version");
    }

    const warning = updated.warning;

    // Best-effort re-index: the restored body changes searchable text.
    const searchVectorResult = await updateSearchVector({
      safeDb,
      clauseId,
      title: updated.clauseTitle,
      description: updated.clauseDescription,
      body: updated.restoredBody,
    });
    if (Result.isError(searchVectorResult)) {
      captureError(
        searchVectorResult.error,
        handlerErrorContext(
          "versions.restoreClauseVersion.searchVectorResult_error",
          { clauseId },
        ),
      );
    }

    return Result.ok({
      ...updated.row,
      clauseWarnings: warning === undefined ? [] : [warning],
    });
  },
);

export default restoreClauseVersion;
