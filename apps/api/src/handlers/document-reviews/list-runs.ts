/**
 * Review history for one document, newest first.
 *
 * Keyset-paginated on `(created_at, id)` descending, matching the
 * `(workspace_id, entity_id, file_field_id, created_at DESC, id DESC)` index,
 * so a document with a long review history pages at constant cost.
 *
 * Each summary carries how its findings were decided, aggregated in the same
 * statement: the counts are a fact about the finding rows, and one grouped
 * join keeps them from becoming either a stored duplicate or a second query.
 *
 * The pinned basis is projected down to the four values a history row reads —
 * what the run was measured against and for whom — rather than sent whole: the
 * snapshot embeds every confirmed position, which a list of ten runs has no
 * use for.
 *
 * `includeLatest` answers with the newest run in full as well. Opening the
 * review facet needs both this history and the run it restores; asking for the
 * run by id afterwards is a second sequential round the reader waits through,
 * and the id only becomes known from this very answer.
 */

import { Result } from "better-result";
import { and, desc, eq, getColumns, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import {
  booleanFromString,
  numberFromString,
} from "@stll/api-contract/http-input";

import {
  documentReviewFindings,
  documentReviewRuns,
  fields,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import {
  paginationCursorSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import {
  decisionCountColumns,
  toDecisionCounts,
} from "@/api/lib/document-review/decision-counts";
import { readDocumentReviewRunDetail } from "@/api/lib/document-review/read-run-detail";
import type { PlaybookPinProvenance } from "@/api/lib/document-review/run-contract";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createCursorPage } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedDocumentReviewRunId } from "@/api/lib/safe-id-boundaries";

const RUNS_PAGE_SIZE_DEFAULT = 20;
const RUNS_PAGE_SIZE_MAX = 50;

/**
 * What a history row says the run was measured against, read out of the pinned
 * basis in the same statement. Each accessor chain is parenthesized so a cast
 * applies to the whole of it rather than to its last operand.
 */
const BASIS_SUMMARY_COLUMNS = {
  playbookName: sql<
    string | null
  >`(${documentReviewRuns.basis} -> 'playbook' -> 'definitionSnapshot' ->> 'name')`,
  playbookProvenance: sql<PlaybookPinProvenance>`(${documentReviewRuns.basis} -> 'playbook' ->> 'provenance')`,
  referenceCount: sql<number>`coalesce(jsonb_array_length(${documentReviewRuns.basis} -> 'references'), 0)::int`,
  /** The party the run was judged for; null when it was judged for no side. */
  perspectiveRole: sql<
    string | null
  >`(${documentReviewRuns.basis} -> 'perspective' ->> 'role')`,
} as const;

const runHistoryCursor = createTimestampIdCursorCodec({
  column: documentReviewRuns.createdAt,
  brandId: brandPersistedDocumentReviewRunId,
});

/** Decode the opaque cursor into its keyset predicate. A malformed cursor is a
 *  client error, not an empty page, so it fails the request. */
const runHistoryCursorCondition = (
  cursor: string | undefined,
): Result<SQL | undefined, HandlerError> => {
  if (cursor === undefined) {
    return Result.ok(undefined);
  }
  const decoded = runHistoryCursor.decode(cursor);
  if (decoded === null) {
    return Result.err(
      new HandlerError({ status: 400, message: "Invalid cursor" }),
    );
  }
  return Result.ok(
    runHistoryCursor.keysetAfter({
      cursor: decoded,
      direction: "descending",
      idColumn: documentReviewRuns.id,
    }),
  );
};

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List review runs for one document in a matter, newest first with cursor pagination.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({}),
  query: v.object({
    entityId: resourceIdSchema("entity"),
    fileFieldId: resourceIdSchema("field"),
    cursor: v.optional(paginationCursorSchema()),
    limit: v.optional(
      numberFromString(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.maxValue(RUNS_PAGE_SIZE_MAX),
        ),
      ),
    ),
    includeLatest: v.optional(booleanFromString()),
  }),
} satisfies WorkspaceHandlerConfig;

const listDocumentReviewRuns = createSafeHandler(
  config,
  async function* ({ query, safeDb, session, user, workspaceId }) {
    const limit = normalizeTenantPageLimit(
      query.limit ?? RUNS_PAGE_SIZE_DEFAULT,
    );
    const cursorCondition = yield* runHistoryCursorCondition(query.cursor);

    const rows = yield* Result.await(
      safeDb((tx) => {
        const runs = tx
          .select({
            id: documentReviewRuns.id,
            status: documentReviewRuns.status,
            executor: documentReviewRuns.executor,
            errorCode: documentReviewRuns.errorCode,
            entityVersionId: documentReviewRuns.entityVersionId,
            total: documentReviewRuns.total,
            completed: documentReviewRuns.completed,
            createdAt: documentReviewRuns.createdAt,
            finishedAt: documentReviewRuns.finishedAt,
            createdAtCursor:
              runHistoryCursor.cursorValue.as("created_at_cursor"),
            basisPlaybookName:
              BASIS_SUMMARY_COLUMNS.playbookName.as("basisPlaybookName"),
            basisPlaybookProvenance:
              BASIS_SUMMARY_COLUMNS.playbookProvenance.as(
                "basisPlaybookProvenance",
              ),
            basisReferenceCount: BASIS_SUMMARY_COLUMNS.referenceCount.as(
              "basisReferenceCount",
            ),
            basisPerspectiveRole: BASIS_SUMMARY_COLUMNS.perspectiveRole.as(
              "basisPerspectiveRole",
            ),
          })
          .from(documentReviewRuns)
          // A file field is a row of one entity version, so the id the
          // caller holds names only the version it is looking at. A run is a
          // record of the document, not of a version of it: every run whose
          // field sits on the same property of this entity belongs to this
          // history, and its own `entityVersionId` says which version it read.
          .where(
            and(
              eq(documentReviewRuns.workspaceId, workspaceId),
              eq(documentReviewRuns.entityId, query.entityId),
              inArray(
                documentReviewRuns.fileFieldId,
                tx
                  .select({ id: fields.id })
                  .from(fields)
                  .where(
                    and(
                      eq(fields.workspaceId, workspaceId),
                      eq(
                        fields.propertyId,
                        tx
                          .select({ propertyId: fields.propertyId })
                          .from(fields)
                          .where(
                            and(
                              eq(fields.workspaceId, workspaceId),
                              eq(fields.id, query.fileFieldId),
                            ),
                          ),
                      ),
                    ),
                  ),
              ),
              cursorCondition,
            ),
          )
          .orderBy(
            desc(documentReviewRuns.createdAt),
            desc(documentReviewRuns.id),
          )
          .limit(limit + 1)
          .as("runs");

        // Aggregate findings only for the bounded page of runs. An aggregate
        // without GROUP BY returns one row even when the run has no findings
        // (with zero counts).
        const decisions = decisionCountColumns(user.id, new Date());
        const counts = tx
          .select({
            decisionsOpen: decisions.open.as("decisions_open"),
            decisionsAccepted: decisions.accepted.as("decisions_accepted"),
            decisionsDismissed: decisions.dismissed.as("decisions_dismissed"),
          })
          .from(documentReviewFindings)
          .where(
            and(
              eq(documentReviewFindings.runId, runs.id),
              eq(documentReviewFindings.workspaceId, workspaceId),
            ),
          )
          .as("counts");

        return tx
          .select({
            ...getColumns(runs),
            ...getColumns(counts),
          })
          .from(runs)
          .crossJoinLateral(counts)
          .orderBy(desc(runs.createdAt), desc(runs.id))
          .limit(limit + 1);
      }),
    );

    const page = createCursorPage({
      rows,
      limit,
      cursorForItem: (item) =>
        runHistoryCursor.encode(item.createdAtCursor, item.id),
    });

    // The newest run, in full, for a caller that will read it next anyway.
    // Deliberately the newest run rather than "the one the facet will restore":
    // which run a reader is shown is a client decision, and restating it here
    // would be a second copy of that rule free to drift from the first. A page
    // reached by cursor has no newest run to speak for.
    const latestRunId =
      query.includeLatest === true && query.cursor === undefined
        ? (page.items.at(0)?.id ?? null)
        : null;
    const latest =
      latestRunId === null
        ? null
        : yield* readDocumentReviewRunDetail({
            safeDb,
            workspaceId,
            organizationId: session.activeOrganizationId,
            runId: latestRunId,
            userId: user.id,
          });

    // The cursor projection is a pagination mechanism, not part of the run, so
    // the response object is listed out rather than spread from the row.
    return Result.ok({
      ...page,
      latest,
      items: page.items.map((run) => ({
        id: run.id,
        status: run.status,
        executor: run.executor,
        errorCode: run.errorCode,
        entityVersionId: run.entityVersionId,
        total: run.total,
        completed: run.completed,
        createdAt: run.createdAt.toISOString(),
        finishedAt: run.finishedAt?.toISOString() ?? null,
        decisionCounts: toDecisionCounts(run),
        basis: {
          playbookName: run.basisPlaybookName,
          playbookProvenance: run.basisPlaybookProvenance,
          referenceCount: run.basisReferenceCount,
          perspectiveRole: run.basisPerspectiveRole,
        },
      })),
    });
  },
);

export default listDocumentReviewRuns;
