import { Result } from "better-result";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import { LIBRARY_SECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";
import {
  euProvisionSourceUrl,
  parseEuProvisionAnchor,
} from "@stll/legal-atlas/eu-provision-citations";

import {
  caseLawDecisions,
  legislationDocuments,
  libraryCitationOccurrences,
  libraryEditions,
  librarySections,
} from "@/api/db/schema";
import { librarySectionParamsSchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readCapped } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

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
  "actContextBasis",
  "temporalBasis",
  "createdAt",
] as const satisfies readonly (keyof LibraryCitationOccurrenceRow)[];

const CITATION_OCCURRENCE_COLUMNS = {
  id: libraryCitationOccurrences.id,
  resolutionStatus: libraryCitationOccurrences.resolutionStatus,
  targetKind: libraryCitationOccurrences.targetKind,
  targetJurisdiction: libraryCitationOccurrences.targetJurisdiction,
  targetEli: libraryCitationOccurrences.targetEli,
  targetReferenceLabel: libraryCitationOccurrences.targetReferenceLabel,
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

type ResolvedDecisionTarget = {
  id: string;
  caseNumber: string;
  court: string;
  country: string;
  language: string | null;
  slug: string | null;
};

type GroupedStatuteCitation = {
  sourceUrl: string | null;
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
  decisionTarget: ResolvedDecisionTarget | null;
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
              .filter((id): id is string => id !== null && id.length > 0),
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

        const decisionById = new Map<string, ResolvedDecisionTarget>();
        if (uniqueDecisionIds.length > 0) {
          const decisionRows = await tx
            .select({
              id: caseLawDecisions.id,
              caseNumber: caseLawDecisions.caseNumber,
              court: caseLawDecisions.court,
              country: caseLawDecisions.country,
              language: caseLawDecisions.language,
              slug: caseLawDecisions.slug,
            })
            .from(caseLawDecisions)
            .where(
              inArray(sql`${caseLawDecisions.id}::text`, uniqueDecisionIds),
            );

          for (const decision of decisionRows) {
            decisionById.set(decision.id, decision);
          }
        }

        return { rows, truncated, statuteByEli, decisionById };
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

    const occurrences = loaded.rows.map(({ targetReferenceLabel, ...row }) => {
      // A citation of an act alone links to the act; one of a provision that
      // could not be confirmed only states what it means.
      const isLinked =
        row.resolutionStatus === "resolved" ||
        row.targetProvisionAnchor === null;
      const euReference =
        row.targetJurisdiction === "EU" &&
        row.targetKind === "statute_provision" &&
        row.targetProvisionAnchor
          ? parseEuProvisionAnchor(row.targetProvisionAnchor)
          : null;
      const sourceUrl =
        euReference && targetReferenceLabel
          ? euProvisionSourceUrl(targetReferenceLabel, euReference)
          : null;
      const statuteTarget =
        isLinked && row.targetEli !== null
          ? (loaded.statuteByEli.get(row.targetEli) ?? null)
          : null;
      const decisionTarget =
        row.targetDecisionId !== null
          ? (loaded.decisionById.get(row.targetDecisionId) ?? null)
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
            sourceUrl,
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
            decisionTarget,
          });
        }
      }

      return {
        ...row,
        sourceUrl,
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
  },
);

export default listLibrarySectionCitations;
