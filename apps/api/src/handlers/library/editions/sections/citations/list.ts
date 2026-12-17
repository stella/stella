import { Result } from "better-result";
import { and, asc, desc, eq, inArray } from "drizzle-orm";

import { LIBRARY_SECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import {
  legislationDocuments,
  libraryCitationOccurrences,
  libraryEditions,
  librarySections,
} from "@/api/db/schema";
import { librarySectionParamsSchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readCitedDecisions } from "@/api/lib/case-law/cited-decision-reads";
import type {
  CitedDecision,
  CitedDecisionsReader,
} from "@/api/lib/case-law/cited-decision-reads";
import { readCapped } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

type LibraryCitationOccurrenceRow =
  typeof libraryCitationOccurrences.$inferSelect;
const UNPROJECTED_CITATION_OCCURRENCE_COLUMNS = [
  // Grouping returns deduplicated target summaries; extraction provenance stays internal.
  "organizationId",
  "editionId",
  "revisionId",
  "sectionId",
  "noteId",
  "evidence",
  "resolutionStatus",
  "targetReferenceLabel",
  "actContextBasis",
  "temporalBasis",
  "createdAt",
] as const satisfies readonly (keyof LibraryCitationOccurrenceRow)[];

const CITATION_OCCURRENCE_COLUMNS = {
  id: libraryCitationOccurrences.id,
  targetKind: libraryCitationOccurrences.targetKind,
  targetJurisdiction: libraryCitationOccurrences.targetJurisdiction,
  targetEli: libraryCitationOccurrences.targetEli,
  targetProvisionAnchor: libraryCitationOccurrences.targetProvisionAnchor,
  targetDecisionId: libraryCitationOccurrences.targetDecisionId,
  rawText: libraryCitationOccurrences.rawText,
  blockAnchorId: libraryCitationOccurrences.blockAnchorId,
  startOffset: libraryCitationOccurrences.startOffset,
  endOffset: libraryCitationOccurrences.endOffset,
  relation: libraryCitationOccurrences.relation,
};

type MissingCitationColumn = UnprojectedColumns<
  LibraryCitationOccurrenceRow,
  typeof CITATION_OCCURRENCE_COLUMNS,
  (typeof UNPROJECTED_CITATION_OCCURRENCE_COLUMNS)[number]
>;
type UnexpectedCitationColumn = UnbackedProjectionKeys<
  LibraryCitationOccurrenceRow,
  typeof CITATION_OCCURRENCE_COLUMNS,
  (typeof UNPROJECTED_CITATION_OCCURRENCE_COLUMNS)[number]
>;
true satisfies MissingCitationColumn extends never ? true : never;
true satisfies UnexpectedCitationColumn extends never ? true : never;

const MAX_OCCURRENCES_PER_SECTION = 500;

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List statutory provisions and court decisions cited in a single internal library section shard.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
    readClass: "tenant",
  },
  params: librarySectionParamsSchema,
} satisfies HandlerConfig;

type ResolvedStatuteTarget = {
  documentId: string;
  country: string;
  eli: string;
  slug: string | null;
  title: string;
  versionValidFrom: string | null;
};

type GroupedStatuteCitation = {
  targetEli: string;
  targetJurisdiction: string | null;
  targetProvisionAnchor: string | null;
  rawText: string;
  occurrenceCount: number;
  blockAnchorIds: string[];
  statuteTarget: ResolvedStatuteTarget | null;
};

type GroupedDecisionCitation = {
  targetDecisionId: string | null;
  targetJurisdiction: string | null;
  rawText: string;
  occurrenceCount: number;
  blockAnchorIds: string[];
  decisionTarget: CitedDecision | null;
};

type LibrarySectionCitationsOptions = {
  /** Reads the decisions the citations name; a test reads its own corpus. */
  readDecisions?: CitedDecisionsReader;
};

export const createListLibrarySectionCitations = ({
  readDecisions = readCitedDecisions,
}: LibrarySectionCitationsOptions = {}) =>
  createSafeRootHandler(config, async function* ({ safeDb, session, params }) {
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

        const { rows, truncated } = await readCapped(
          tx
            .select(CITATION_OCCURRENCE_COLUMNS)
            .from(libraryCitationOccurrences)
            .where(
              and(
                eq(libraryCitationOccurrences.organizationId, organizationId),
                eq(libraryCitationOccurrences.editionId, editionId),
                eq(libraryCitationOccurrences.revisionId, section.revisionId),
                eq(libraryCitationOccurrences.sectionId, section.id),
              ),
            )
            .orderBy(asc(libraryCitationOccurrences.startOffset)),
          MAX_OCCURRENCES_PER_SECTION,
        );

        const uniqueElis = [
          ...new Set(
            rows
              .map((row) => row.targetEli)
              .filter((eli): eli is string => eli !== null && eli.length > 0),
          ),
        ];
        const uniqueDecisionIds = [
          ...new Set(
            rows
              .map((row) => row.targetDecisionId)
              .filter((id) => id !== null)
              .map(brandPersistedCaseLawDecisionId),
          ),
        ];

        const statuteByEli = new Map<string, ResolvedStatuteTarget>();
        if (uniqueElis.length > 0) {
          const statuteRows = await tx
            .select({
              documentId: legislationDocuments.id,
              country: legislationDocuments.country,
              eli: legislationDocuments.eli,
              slug: legislationDocuments.slug,
              title: legislationDocuments.title,
              versionValidFrom: legislationDocuments.versionValidFrom,
            })
            .from(legislationDocuments)
            .where(inArray(legislationDocuments.eli, uniqueElis))
            .orderBy(desc(legislationDocuments.versionValidFrom))
            .limit(uniqueElis.length * 10);

          for (const statute of statuteRows) {
            if (!statuteByEli.has(statute.eli)) {
              statuteByEli.set(statute.eli, statute);
            }
          }
        }

        return { rows, truncated, statuteByEli, uniqueDecisionIds };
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

    // Read once the tenant transaction is closed, on the public corpus's own
    // connection.
    const decisionByNamedId = yield* Result.await(
      Result.tryPromise(
        async () => await readDecisions(loaded.uniqueDecisionIds),
      ),
    );

    const statutesByKey = new Map<string, GroupedStatuteCitation>();
    const decisionsByKey = new Map<string, GroupedDecisionCitation>();

    const occurrences = loaded.rows.map((row) => {
      const statuteTarget =
        row.targetEli !== null
          ? (loaded.statuteByEli.get(row.targetEli) ?? null)
          : null;
      const decisionTarget =
        row.targetDecisionId !== null
          ? (decisionByNamedId.get(row.targetDecisionId) ?? null)
          : null;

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
            statuteTarget,
          });
        }
      } else if (row.targetKind === "case_law_decision") {
        // Grouped by the decision opened: citations saved under an absorbed
        // row's id and under the decision it went into are one entry.
        const openedId = decisionTarget?.id ?? row.targetDecisionId;
        const key = openedId ?? row.rawText.toLowerCase();
        const existing = decisionsByKey.get(key);
        if (existing) {
          existing.occurrenceCount += 1;
          if (!existing.blockAnchorIds.includes(row.blockAnchorId)) {
            existing.blockAnchorIds.push(row.blockAnchorId);
          }
        } else {
          decisionsByKey.set(key, {
            targetDecisionId: openedId,
            targetJurisdiction: row.targetJurisdiction,
            rawText: row.rawText,
            occurrenceCount: 1,
            blockAnchorIds: [row.blockAnchorId],
            decisionTarget,
          });
        }
      }

      return {
        ...row,
        statuteTarget,
        decisionTarget,
      };
    });

    return Result.ok({
      statutes: [...statutesByKey.values()].toSorted(
        (a, b) => b.occurrenceCount - a.occurrenceCount,
      ),
      decisions: [...decisionsByKey.values()].toSorted(
        (a, b) => b.occurrenceCount - a.occurrenceCount,
      ),
      occurrences,
      truncated: loaded.truncated,
    });
  });

export default createListLibrarySectionCitations();
