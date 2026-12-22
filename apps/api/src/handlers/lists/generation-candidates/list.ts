import { panic, Result } from "better-result";
import { and, asc, eq, gt, inArray, or } from "drizzle-orm";
import * as v from "valibot";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";
import { numberFromString } from "@stll/api-contract/http-input";

import { allOf } from "@/api/db/predicates";
import {
  legalListGenerationCandidates,
  legalListGenerationCandidateSources,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { LIMITS } from "@/api/lib/limits";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedLegalListGenerationCandidateId } from "@/api/lib/safe-id-boundaries";

const paramsSchema = workspaceParams({
  listId: resourceIdSchema("legalList"),
  runId: resourceIdSchema("legalListGenerationRun"),
});
const querySchema = v.object({
  limit: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(LIMITS.legalListGenerationCandidatesMax),
      ),
    ),
  ),
  cursor: v.optional(paginationCursorSchema()),
});
const config = {
  effect: "unverified",
  contract: "patch",
  featureAccess: { type: "required", featureId: LEGAL_LISTS_FEATURE_ID },
  description:
    "List one generation run's candidates in proposal order with cursor " +
    "pagination: the proposed item fields, a fact's proposed fact details " +
    "(null for other item types; a null scoring is accepted as included), " +
    "the candidate's status, the item it was accepted as when it has one, " +
    "and the sources it cites. The run's own status is returned alongside " +
    "the page.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "workflow_orchestration",
    consumesServices: false,
  },
  params: paramsSchema,
  query: querySchema,
} satisfies WorkspaceHandlerConfig;

type CandidateCursor = {
  position: number;
  id: SafeId<"legalListGenerationCandidate">;
};

const decodeCursor = (value: string): CandidateCursor | null => {
  const parts = decodePaginationCursor(value);
  const position = Number(parts?.at(0));
  const id = parts?.at(1);
  if (!Number.isInteger(position) || !isUuidPaginationCursorPart(id)) {
    return null;
  }
  return {
    position,
    id: brandPersistedLegalListGenerationCandidateId(id),
  };
};

const readGenerationCandidates = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, params, query }) {
    const limit = normalizeTenantPageLimit(
      query.limit ?? LIMITS.legalListGenerationCandidatesMax,
    );
    const conditions = [
      eq(legalListGenerationCandidates.workspaceId, workspaceId),
      eq(legalListGenerationCandidates.listId, params.listId),
      eq(legalListGenerationCandidates.runId, params.runId),
    ];
    if (query.cursor) {
      const cursor = decodeCursor(query.cursor);
      if (!cursor) {
        return Result.err(
          new HandlerError({ status: 400, message: "Invalid cursor" }),
        );
      }
      const cursorCondition = or(
        gt(legalListGenerationCandidates.position, cursor.position),
        and(
          eq(legalListGenerationCandidates.position, cursor.position),
          gt(legalListGenerationCandidates.id, cursor.id),
        ),
      );
      if (cursorCondition) {
        conditions.push(cursorCondition);
      }
    }

    const result = yield* Result.await(
      safeDb(async (tx) => {
        const run = await tx.query.legalListGenerationRuns.findFirst({
          where: {
            id: { eq: params.runId },
            listId: { eq: params.listId },
            workspaceId: { eq: workspaceId },
          },
          columns: { id: true, status: true },
        });
        if (!run) {
          return null;
        }
        const candidates = await tx
          .select({
            id: legalListGenerationCandidates.id,
            position: legalListGenerationCandidates.position,
            name: legalListGenerationCandidates.name,
            description: legalListGenerationCandidates.description,
            itemType: legalListGenerationCandidates.itemType,
            itemStatus: legalListGenerationCandidates.itemStatus,
            priority: legalListGenerationCandidates.priority,
            dueDate: legalListGenerationCandidates.dueDate,
            suggestedAssigneeUserIds:
              legalListGenerationCandidates.suggestedAssigneeUserIds,
            occurredOn: legalListGenerationCandidates.occurredOn,
            occurredOnPrecision:
              legalListGenerationCandidates.occurredOnPrecision,
            evidenceKind: legalListGenerationCandidates.evidenceKind,
            medium: legalListGenerationCandidates.medium,
            confidence: legalListGenerationCandidates.confidence,
            interpretationNote:
              legalListGenerationCandidates.interpretationNote,
            scoring: legalListGenerationCandidates.scoring,
            status: legalListGenerationCandidates.status,
            acceptedEntityId: legalListGenerationCandidates.acceptedEntityId,
          })
          .from(legalListGenerationCandidates)
          .where(allOf(conditions))
          .orderBy(
            asc(legalListGenerationCandidates.position),
            asc(legalListGenerationCandidates.id),
          )
          .limit(limit + 1);
        const candidateIds = candidates
          .slice(0, limit)
          .map((candidate) => candidate.id);
        const sources =
          candidateIds.length === 0
            ? []
            : await tx
                .select({
                  id: legalListGenerationCandidateSources.id,
                  candidateId: legalListGenerationCandidateSources.candidateId,
                  sourceEntityId:
                    legalListGenerationCandidateSources.sourceEntityId,
                  sourceEntityVersionId:
                    legalListGenerationCandidateSources.sourceEntityVersionId,
                  locator: legalListGenerationCandidateSources.locator,
                  quote: legalListGenerationCandidateSources.quote,
                })
                .from(legalListGenerationCandidateSources)
                .where(
                  and(
                    eq(
                      legalListGenerationCandidateSources.workspaceId,
                      workspaceId,
                    ),
                    inArray(
                      legalListGenerationCandidateSources.candidateId,
                      candidateIds,
                    ),
                  ),
                )
                .orderBy(asc(legalListGenerationCandidateSources.id))
                .limit(
                  LIMITS.legalListGenerationCandidatesMax *
                    LIMITS.legalListGenerationCandidateSourcesMax,
                );
        // Seeded with every page candidate so a candidate without sources
        // still has an entry and a miss on lookup is an invariant breach.
        const sourcesByCandidate = new Map<
          SafeId<"legalListGenerationCandidate">,
          typeof sources
        >(candidateIds.map((id) => [id, []]));
        for (const source of sources) {
          (
            sourcesByCandidate.get(source.candidateId) ??
            panic(`Source for unselected candidate ${source.candidateId}`)
          ).push(source);
        }
        return { runStatus: run.status, candidates, sourcesByCandidate };
      }),
    );
    if (!result) {
      return Result.err(
        new HandlerError({ status: 404, message: "Generation not found" }),
      );
    }
    const page = createCursorPage({
      rows: result.candidates,
      limit,
      cursorForItem: (candidate) =>
        encodePaginationCursor([candidate.position, candidate.id]),
    });
    return Result.ok({
      ...page,
      runStatus: result.runStatus,
      items: page.items.map(
        ({
          occurredOn,
          occurredOnPrecision,
          evidenceKind,
          medium,
          confidence,
          interpretationNote,
          scoring,
          ...candidate
        }) => ({
          ...candidate,
          factDetails:
            candidate.itemType === LIST_ITEM_TYPE.FACT
              ? {
                  occurredOn:
                    occurredOn === null || occurredOnPrecision === null
                      ? null
                      : { date: occurredOn, precision: occurredOnPrecision },
                  evidenceKind,
                  medium,
                  confidence,
                  interpretationNote,
                  scoring,
                }
              : null,
          sources:
            result.sourcesByCandidate.get(candidate.id) ??
            panic(`Candidate ${candidate.id} missing from source grouping`),
        }),
      ),
    });
  },
);

export default readGenerationCandidates;
