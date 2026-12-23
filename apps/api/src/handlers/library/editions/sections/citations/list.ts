import { Result } from "better-result";
import { and, asc, eq, inArray } from "drizzle-orm";

import { LIBRARY_SECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";
import { classifyFailure } from "@stll/errors";
import {
  euProvisionSourceUrl,
  parseEuProvisionAnchor,
} from "@stll/legal-atlas/eu-provision-citations";
import { Temporal } from "@stll/time";

import {
  caseLawDecisions,
  libraryCitationOccurrences,
  libraryEditions,
  librarySections,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { librarySectionParamsSchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readCapped } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { storedWindowOpenedBy } from "@/api/lib/legal-search/legislation-validity-window";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import {
  citedActKey,
  type CorpusActLink,
  readCorpusActLinks,
} from "@/api/lib/library/corpus-act-links";
import { parseLawAddress } from "@/api/lib/library/law-address";
import { citationDay } from "@/api/lib/library/stated-citations";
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
  "actContextBasis",
] as const satisfies readonly (keyof LibraryCitationOccurrenceRow)[];

const CITATION_OCCURRENCE_COLUMNS = {
  id: libraryCitationOccurrences.id,
  resolutionStatus: libraryCitationOccurrences.resolutionStatus,
  resolutionReason: libraryCitationOccurrences.resolutionReason,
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
  temporalBasis: libraryCitationOccurrences.temporalBasis,
  origin: libraryCitationOccurrences.origin,
  statedAddress: libraryCitationOccurrences.statedAddress,
  appliedOn: libraryCitationOccurrences.appliedOn,
  createdAt: libraryCitationOccurrences.createdAt,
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
  statuteTarget: CorpusActLink | null;
};

type GroupedDecisionCitation = {
  targetDecisionId: string | null;
  targetJurisdiction: string | null;
  rawText: string;
  occurrenceCount: number;
  blockAnchorIds: string[];
  decisionTarget: ResolvedDecisionTarget | null;
};

const readDecisionTargets = async (
  tx: Transaction,
  decisionIds: readonly string[],
): Promise<ReadonlyMap<string, ResolvedDecisionTarget>> => {
  if (decisionIds.length === 0) {
    return new Map();
  }
  const decisions = await tx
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
      inArray(
        caseLawDecisions.id,
        decisionIds.map(brandPersistedCaseLawDecisionId),
      ),
    )
    .limit(decisionIds.length);
  return new Map(decisions.map((decision) => [decision.id, decision]));
};

/**
 * A detected citation of an act alone links to the act; one of a provision
 * that could not be confirmed, and any stated link that could not, only says
 * what it means.
 */
const isLinked = ({
  origin,
  resolutionStatus,
  targetProvisionAnchor,
}: Pick<
  LibraryCitationOccurrenceRow,
  "origin" | "resolutionStatus" | "targetProvisionAnchor"
>): boolean =>
  resolutionStatus === "resolved" ||
  (origin === "detected" && targetProvisionAnchor === null);

/** The address an author stated, where it is a web page. */
const statedPage = (address: string | null): string | null =>
  address !== null && /^https?:\/\//iu.test(address) ? address : null;

const NO_READER_ORIGINS: ReadonlySet<string> = new Set();

/** Whether a publisher's address itself leads to the provision it is for. */
const namesProvision = (address: string): boolean => {
  const law = parseLawAddress(address, NO_READER_ORIGINS);
  return law.type === "eu_act" && law.provision.type === "anchor";
};

type CitedWording = {
  citedOn: string;
  temporalBasis: LibraryCitationOccurrenceRow["temporalBasis"];
};

/** Where the publisher shows the cited act, for one that is not held here. */
const publisherPage = ({
  row: {
    targetJurisdiction,
    targetKind,
    targetProvisionAnchor,
    targetReferenceLabel,
    statedAddress,
  },
  wording: { temporalBasis },
}: {
  row: Pick<
    LibraryCitationOccurrenceRow,
    | "statedAddress"
    | "targetJurisdiction"
    | "targetKind"
    | "targetProvisionAnchor"
    | "targetReferenceLabel"
  >;
  wording: CitedWording;
}): string | null => {
  const stated = statedPage(statedAddress);
  // Only the author's own address names the day of the wording, or a place
  // within an article: the page of the act is built down to the article.
  if (
    stated !== null &&
    (temporalBasis === "explicit_version" || namesProvision(stated))
  ) {
    return stated;
  }
  const euReference =
    targetJurisdiction === "EU" &&
    targetKind === "statute_provision" &&
    targetProvisionAnchor
      ? parseEuProvisionAnchor(targetProvisionAnchor)
      : null;
  return euReference && targetReferenceLabel
    ? (euProvisionSourceUrl(targetReferenceLabel, euReference) ?? stated)
    : stated;
};

/** A wording that began after the day a link names is not the one it means. */
const isWordingMeant = (
  act: CorpusActLink,
  { citedOn, temporalBasis }: CitedWording,
): boolean =>
  temporalBasis !== "explicit_version" || storedWindowOpenedBy(act, citedOn);

export const createListLibrarySectionCitations = (
  legislationDb: LegislationReadDb,
) =>
  createSafeRootHandler(config, async function* ({ safeDb, session, params }) {
    const organizationId = session.activeOrganizationId;
    const { editionId, sectionId } = params;

    const loaded = yield* Result.await(
      safeDb(async (tx) => {
        const [edition] = await tx
          .select({
            id: libraryEditions.id,
            editorialCutoffDate: libraryEditions.editorialCutoffDate,
          })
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

        const read = await readCapped(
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
        const rows = read.type === "complete" ? read.rows : read.shown;

        const uniqueDecisionIds = [
          ...new Set(
            rows.map((row) => row.targetDecisionId).filter((id) => id !== null),
          ),
        ];

        const decisionById = await readDecisionTargets(tx, uniqueDecisionIds);

        return {
          rows: rows.map(({ temporalBasis, appliedOn, createdAt, ...row }) => ({
            row,
            wording: {
              temporalBasis,
              citedOn:
                appliedOn ??
                citationDay(
                  temporalBasis === "editorial_cutoff"
                    ? edition.editorialCutoffDate
                    : null,
                  Temporal.Instant.fromEpochMilliseconds(createdAt.getTime()),
                ),
            },
          })),
          truncated: read.type === "partial",
          decisionById,
        };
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

    const linkedActs = loaded.rows.flatMap(({ row, wording }) =>
      isLinked(row) && row.targetEli !== null
        ? [{ eli: row.targetEli, citedOn: wording.citedOn }]
        : [],
    );
    const actLinks = yield* Result.await(
      Result.tryPromise({
        try: async () => await readCorpusActLinks(linkedActs, legislationDb),
        catch: (cause) =>
          classifyFailure(
            new HandlerError({
              status: 500,
              message: "Could not read the cited acts",
              cause,
            }),
            "upstream_unavailable",
          ),
      }),
    );

    const statutesByKey = new Map<string, GroupedStatuteCitation>();
    const decisionsByKey = new Map<string, GroupedDecisionCitation>();

    const occurrences = loaded.rows.map(
      ({
        row: { targetReferenceLabel, statedAddress, origin, ...row },
        wording,
      }) => {
        const { citedOn, temporalBasis } = wording;
        const sourceUrl = publisherPage({
          row: { ...row, targetReferenceLabel, statedAddress },
          wording,
        });
        const heldAct =
          isLinked({ ...row, origin }) && row.targetEli !== null
            ? actLinks.get(citedActKey({ eli: row.targetEli, citedOn }))
            : undefined;
        const statuteTarget =
          heldAct !== undefined && isWordingMeant(heldAct, wording)
            ? heldAct
            : null;
        const decisionTarget =
          row.targetDecisionId !== null
            ? (loaded.decisionById.get(row.targetDecisionId) ?? null)
            : null;

        if (row.targetKind === "statute_provision" && row.targetEli !== null) {
          const day = temporalBasis === "explicit_version" ? citedOn : "";
          const key = `${row.targetEli}@${day}#${row.targetProvisionAnchor ?? ""}`;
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
      },
    );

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

export default createListLibrarySectionCitations(legislationPublicReadDb);
