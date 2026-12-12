import { Result } from "better-result";
import { and, asc, eq } from "drizzle-orm";

import { LIBRARY_SECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import {
  libraryCitationOccurrences,
  libraryEditions,
  librarySections,
} from "@/api/db/schema";
import { librarySectionParamsSchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const MAX_OCCURRENCES_PER_SECTION = 500;

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List statutory provisions and court decisions cited in a single internal library section shard.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "covered", by: "read_library_passage" },
  params: librarySectionParamsSchema,
} satisfies HandlerConfig;

type GroupedStatuteCitation = {
  targetEli: string;
  targetJurisdiction: string | null;
  targetProvisionAnchor: string | null;
  rawText: string;
  occurrenceCount: number;
  blockAnchorIds: string[];
};

type GroupedDecisionCitation = {
  targetDecisionId: string | null;
  targetJurisdiction: string | null;
  rawText: string;
  occurrenceCount: number;
  blockAnchorIds: string[];
};

const listLibrarySectionCitations = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params }) {
    const organizationId = session.activeOrganizationId;
    const { editionId, sectionId } = params;

    const loaded = yield* Result.await(
      safeDb(async (tx) => {
        const [edition] = await tx
          .select({ id: libraryEditions.id })
          .from(libraryEditions)
          .where(
            and(
              eq(libraryEditions.id, editionId),
              eq(libraryEditions.organizationId, organizationId),
            ),
          )
          .limit(1);

        if (!edition) {
          return null;
        }

        const [section] = await tx
          .select({
            id: librarySections.id,
            revisionId: librarySections.revisionId,
          })
          .from(librarySections)
          .where(
            and(
              eq(librarySections.id, sectionId),
              eq(librarySections.editionId, editionId),
              eq(librarySections.organizationId, organizationId),
            ),
          )
          .limit(1);

        if (!section) {
          return null;
        }

        const rows = await tx
          .select({
            id: libraryCitationOccurrences.id,
            targetKind: libraryCitationOccurrences.targetKind,
            targetJurisdiction: libraryCitationOccurrences.targetJurisdiction,
            targetEli: libraryCitationOccurrences.targetEli,
            targetProvisionAnchor:
              libraryCitationOccurrences.targetProvisionAnchor,
            targetDecisionId: libraryCitationOccurrences.targetDecisionId,
            rawText: libraryCitationOccurrences.rawText,
            blockAnchorId: libraryCitationOccurrences.blockAnchorId,
            startOffset: libraryCitationOccurrences.startOffset,
            endOffset: libraryCitationOccurrences.endOffset,
            relation: libraryCitationOccurrences.relation,
          })
          .from(libraryCitationOccurrences)
          .where(
            and(
              eq(libraryCitationOccurrences.organizationId, organizationId),
              eq(libraryCitationOccurrences.editionId, editionId),
              eq(libraryCitationOccurrences.revisionId, section.revisionId),
              eq(libraryCitationOccurrences.sectionId, section.id),
            ),
          )
          .orderBy(asc(libraryCitationOccurrences.startOffset))
          .limit(MAX_OCCURRENCES_PER_SECTION);

        return rows;
      }),
    );

    if (loaded === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_SECTION_NOT_FOUND_CODE,
          message: "Library section not found",
        }),
      );
    }

    const statutesByKey = new Map<string, GroupedStatuteCitation>();
    const decisionsByKey = new Map<string, GroupedDecisionCitation>();

    for (const row of loaded) {
      if (row.targetKind === "statute_provision" && row.targetEli !== null) {
        const key = `${row.targetEli}#${row.targetProvisionAnchor ?? ""}`;
        const existing = statutesByKey.get(key);
        if (existing) {
          existing.occurrenceCount += 1;
          if (!existing.blockAnchorIds.includes(row.blockAnchorId)) {
            existing.blockAnchorIds.push(row.blockAnchorId);
          }
        } else {
          statutesByKey.set(key, {
            targetEli: row.targetEli,
            targetJurisdiction: row.targetJurisdiction,
            targetProvisionAnchor: row.targetProvisionAnchor,
            rawText: row.rawText,
            occurrenceCount: 1,
            blockAnchorIds: [row.blockAnchorId],
          });
        }
      } else if (row.targetKind === "case_law_decision") {
        const key = row.targetDecisionId ?? row.rawText.toLowerCase();
        const existing = decisionsByKey.get(key);
        if (existing) {
          existing.occurrenceCount += 1;
          if (!existing.blockAnchorIds.includes(row.blockAnchorId)) {
            existing.blockAnchorIds.push(row.blockAnchorId);
          }
        } else {
          decisionsByKey.set(key, {
            targetDecisionId: row.targetDecisionId,
            targetJurisdiction: row.targetJurisdiction,
            rawText: row.rawText,
            occurrenceCount: 1,
            blockAnchorIds: [row.blockAnchorId],
          });
        }
      }
    }

    return Result.ok({
      statutes: [...statutesByKey.values()].toSorted(
        (a, b) => b.occurrenceCount - a.occurrenceCount,
      ),
      decisions: [...decisionsByKey.values()].toSorted(
        (a, b) => b.occurrenceCount - a.occurrenceCount,
      ),
      occurrences: loaded,
    });
  },
);

export default listLibrarySectionCitations;
