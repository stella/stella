/**
 * The facts a verification is checked against, read from a list at the
 * moment the run starts and pinned on the run by value.
 *
 * Held facts are left out: `held` means a reviewer has not yet confirmed the
 * fact can be relied on. A rejected source is left off its fact, since it no
 * longer says where the fact comes from. Each source carries its document's
 * name as it stood, so the run still says where a fact comes from after the
 * document is renamed or removed.
 */

import { panic } from "better-result";
import { and, asc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";

import {
  entities,
  legalListFactDetails,
  legalListItems,
  legalListItemSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { VERIFICATION_LIMITS } from "@/api/lib/lists/verification/contract";
import type {
  VerificationEvidence,
  VerificationEvidenceFact,
  VerificationEvidenceSource,
} from "@/api/lib/lists/verification/contract";

/** Pinned text is bounded: the run row carries every fact by value. */
const clip = (text: string): string =>
  text.slice(0, VERIFICATION_LIMITS.EVIDENCE_TEXT_MAX);

type ReadEvidenceArgs = {
  tx: Pick<Transaction, "select">;
  workspaceId: SafeId<"workspace">;
  listId: SafeId<"legalList">;
};

export type ReadEvidenceOutcome =
  | { type: "read"; evidence: VerificationEvidence }
  | { type: "too-many-facts"; count: number };

export const readVerificationEvidence = async ({
  tx,
  workspaceId,
  listId,
}: ReadEvidenceArgs): Promise<ReadEvidenceOutcome> => {
  // One more than the cap, so an oversized list is reported, not truncated.
  const facts = await readListFactRows({
    tx,
    workspaceId,
    listId,
    held: "left-out",
    limit: VERIFICATION_LIMITS.FACTS_PER_RUN_MAX + 1,
  });
  if (facts.length > VERIFICATION_LIMITS.FACTS_PER_RUN_MAX) {
    return { type: "too-many-facts", count: facts.length };
  }

  const sourcesByFact = await readFactSources({
    tx,
    workspaceId,
    factIds: facts.map((fact) => fact.factEntityId),
  });

  return {
    type: "read",
    evidence: {
      listId,
      facts: facts.map((fact): VerificationEvidenceFact => ({
        factEntityId: fact.factEntityId,
        text: clip(fact.text),
        occurredOn: fact.occurredOn,
        occurredOnPrecision: fact.occurredOnPrecision,
        evidenceKind: fact.evidenceKind,
        medium: fact.medium,
        confidence: fact.confidence,
        interpretationNote: fact.interpretationNote,
        sources:
          sourcesByFact.get(fact.factEntityId) ??
          panic("list verification evidence lost a fact's source bucket"),
      })),
    },
  };
};

type ReadListFactRowsArgs = {
  tx: Pick<Transaction, "select">;
  workspaceId: SafeId<"workspace">;
  listId: SafeId<"legalList">;
  /** A run leaves held facts out; the list's graph draws them. */
  held: "left-out" | "included";
  limit: number;
};

/** The list's facts with their details, in list order, up to `limit`. */
export const readListFactRows = async ({
  tx,
  workspaceId,
  listId,
  held,
  limit,
}: ReadListFactRowsArgs) =>
  await tx
    .select({
      factEntityId: legalListItems.entityId,
      text: entities.name,
      occurredOn: legalListFactDetails.occurredOn,
      occurredOnPrecision: legalListFactDetails.occurredOnPrecision,
      evidenceKind: legalListFactDetails.evidenceKind,
      medium: legalListFactDetails.medium,
      confidence: legalListFactDetails.confidence,
      interpretationNote: legalListFactDetails.interpretationNote,
    })
    .from(legalListItems)
    .innerJoin(
      entities,
      and(
        eq(entities.id, legalListItems.entityId),
        eq(entities.workspaceId, legalListItems.workspaceId),
      ),
    )
    .leftJoin(
      legalListFactDetails,
      eq(legalListFactDetails.itemEntityId, legalListItems.entityId),
    )
    .where(
      and(
        eq(legalListItems.workspaceId, workspaceId),
        eq(legalListItems.listId, listId),
        eq(entities.listItemType, LIST_ITEM_TYPE.FACT),
        held === "included"
          ? undefined
          : or(
              isNull(legalListFactDetails.scoring),
              ne(legalListFactDetails.scoring, "held"),
            ),
      ),
    )
    .orderBy(asc(legalListItems.position), asc(legalListItems.entityId))
    .limit(limit);

type ReadFactSourcesArgs = {
  tx: Pick<Transaction, "select">;
  workspaceId: SafeId<"workspace">;
  factIds: readonly SafeId<"entity">[];
};

/**
 * The sources of each named fact as a run pins them: the oldest
 * `SOURCES_PER_FACT_MAX` that have not been rejected, each with its
 * document's name. Every named fact has an entry, empty when it has none.
 */
export const readFactSources = async ({
  tx,
  workspaceId,
  factIds,
}: ReadFactSourcesArgs): Promise<
  ReadonlyMap<SafeId<"entity">, VerificationEvidenceSource[]>
> => {
  const sourcesByFact = new Map<SafeId<"entity">, VerificationEvidenceSource[]>(
    factIds.map((factId) => [factId, []]),
  );
  if (factIds.length === 0) {
    return sourcesByFact;
  }
  // Ranked within each fact, so one heavily sourced fact cannot use up the
  // read and leave the others pinned with no sources.
  const ranked = tx
    .select({
      itemEntityId: legalListItemSources.itemEntityId,
      sourceEntityId: legalListItemSources.sourceEntityId,
      sourceEntityVersionId: legalListItemSources.sourceEntityVersionId,
      locator: legalListItemSources.locator,
      quote: legalListItemSources.quote,
      sourceName: entities.name,
      rank: sql<number>`row_number() over (partition by ${legalListItemSources.itemEntityId} order by ${legalListItemSources.createdAt}, ${legalListItemSources.id})`.as(
        "rank",
      ),
    })
    .from(legalListItemSources)
    .innerJoin(
      entities,
      and(
        eq(entities.id, legalListItemSources.sourceEntityId),
        eq(entities.workspaceId, legalListItemSources.workspaceId),
      ),
    )
    .where(
      and(
        eq(legalListItemSources.workspaceId, workspaceId),
        inArray(legalListItemSources.itemEntityId, [...factIds]),
        ne(legalListItemSources.verificationStatus, "rejected"),
      ),
    )
    .as("ranked");
  const sources = await tx
    .select({
      itemEntityId: ranked.itemEntityId,
      sourceEntityId: ranked.sourceEntityId,
      sourceEntityVersionId: ranked.sourceEntityVersionId,
      locator: ranked.locator,
      quote: ranked.quote,
      sourceName: ranked.sourceName,
    })
    .from(ranked)
    .where(lte(ranked.rank, VERIFICATION_LIMITS.SOURCES_PER_FACT_MAX))
    .orderBy(asc(ranked.itemEntityId), asc(ranked.rank))
    .limit(factIds.length * VERIFICATION_LIMITS.SOURCES_PER_FACT_MAX);

  for (const { itemEntityId, quote, sourceName, ...source } of sources) {
    sourcesByFact.get(itemEntityId)?.push({
      ...source,
      sourceName: clip(sourceName),
      quote: quote === null ? null : clip(quote),
    });
  }
  return sourcesByFact;
};

type ReadHeldFactIdsArgs = ReadEvidenceArgs & {
  /** Narrow to these facts: the held ones among them are returned. */
  factIds: readonly SafeId<"entity">[];
};

/** Which of these facts are on the list and held out of scoring, so a fact
 *  the evidence leaves out reads as held rather than as gone. */
export const readHeldFactIds = async ({
  tx,
  workspaceId,
  listId,
  factIds,
}: ReadHeldFactIdsArgs): Promise<SafeId<"entity">[]> =>
  factIds.length === 0
    ? []
    : (
        await tx
          .select({ factEntityId: legalListItems.entityId })
          .from(legalListItems)
          .innerJoin(
            entities,
            and(
              eq(entities.id, legalListItems.entityId),
              eq(entities.workspaceId, legalListItems.workspaceId),
              eq(entities.listItemType, LIST_ITEM_TYPE.FACT),
            ),
          )
          .innerJoin(
            legalListFactDetails,
            eq(legalListFactDetails.itemEntityId, legalListItems.entityId),
          )
          .where(
            and(
              eq(legalListItems.workspaceId, workspaceId),
              eq(legalListItems.listId, listId),
              inArray(legalListItems.entityId, [...factIds]),
              eq(legalListFactDetails.scoring, "held"),
            ),
          )
          .limit(factIds.length)
      ).map((row) => row.factEntityId);
