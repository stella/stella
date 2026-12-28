import { panic, Result, TaggedError } from "better-result";
import type { InferOk } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { toPlainTextMetadataObject } from "@stll/case-law-ingestion-core/plain-text";
import { validatedCitationScopes } from "@stll/case-law-parsers/citation-scopes";
import type { DecisionIdentifiers } from "@stll/legal-ast/decision-identifier";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DecisionSection, EmptyAst } from "@stll/legal-ast/document-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { citationExtractionVersionOf } from "@/api/handlers/case-law/ingestion/citation-extraction-version";
import { decisionIdentifiersFromMetadata } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { withoutSelfCitations } from "@/api/handlers/case-law/ingestion/pipeline/citations";
import { planDecisionDerivations } from "@/api/handlers/case-law/ingestion/pipeline/decision-plan";
import {
  plannedIdentifiers,
  readDocumentCitations,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-projection";
import { writeDecisionReviews } from "@/api/handlers/case-law/ingestion/pipeline/decision-reviews";
import { rewriteStoredDecisionCitationsTx } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-update";
import type { DerivedOutputVersions } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { CASE_LAW_REVIEW_EXTRACTION_VERSION } from "@/api/handlers/case-law/ingestion/review-outcomes";
import type { RuleCache } from "@/api/handlers/case-law/polarity/rule-engine";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { parsePrimaryReferenceType } from "@/api/lib/legal-search/decision-primary-reference";

/** The document a row stores, as its derivations are read from it. */
type StoredDerivationDocument = {
  /** The sections the row's write stored and read its citations from. */
  sections: DecisionSection[];
  documentAst: DocumentAst | EmptyAst | null;
  metadata: Record<string, unknown>;
  /**
   * The row's own identity as stored. A partial observation can name the
   * decision less fully than the observation the row was written from (a
   * placeholder docket, no ECLI), so the decision does not cite itself by
   * either one's identifiers.
   */
  identity: Required<
    Pick<
      Parameters<typeof decisionIdentifiersFromMetadata>[0],
      "caseNumber" | "caseNumberType" | "ecli"
    >
  >;
};

/** Why a stored document's derivations cannot be planned. */
export const STORED_DERIVATION_REFUSAL = {
  /** The stored citation scopes do not validate against the stored AST. */
  CITATION_SCOPES: "citation-scopes",
  /** A citation the extractor read names no stored section. */
  UNKEYED_CITATION: "unkeyed-citation",
  /** The citation plan could not be projected into graph rows. */
  CITATION_PLAN: "citation-plan",
  /** The stored metadata does not read back as plain-text metadata. */
  METADATA: "metadata",
  /** The row stores no document to derive from. */
  NO_DOCUMENT: "no-document",
  /**
   * The stored document derives less than a complete observation's write
   * would (no reviews where the observation names some), so writing it
   * would leave the row behind.
   */
  INCOMPLETE: "incomplete",
} as const;

export type StoredDerivationRefusal =
  (typeof STORED_DERIVATION_REFUSAL)[keyof typeof STORED_DERIVATION_REFUSAL];

class StoredDerivationRefusedError extends TaggedError(
  "StoredDerivationRefusedError",
)<{
  message: string;
  refusal: StoredDerivationRefusal;
  cause?: unknown;
}> {}

type PlanStoredDerivationsOptions = {
  decisionId: SafeId<"caseLawDecision">;
  /** The row's country, as stored. */
  country: string;
  /**
   * The observation, read only for its identity: its language and the
   * identifiers a decision does not cite itself by. Never its document.
   */
  identity:
    IngestionResult | { language: string; identifiers: DecisionIdentifiers };
  stored: StoredDerivationDocument;
  scopedDb: ScopedDb;
  polarityRules?: RuleCache | undefined;
};

/**
 * The citations and reviews a row's stored document derives, planned as a
 * complete write of that document plans them: its citations read out of its
 * stored sections (`readDocumentCitations`), its own identifiers left out,
 * and both derivations planned by `planDecisionDerivations`. Every citation
 * keys to a stored section by construction; one that does not is refused
 * with the rest of the plan, never dropped.
 */
export const planStoredDerivations = async ({
  decisionId,
  country,
  identity,
  stored,
  scopedDb,
  polarityRules,
}: PlanStoredDerivationsOptions) => {
  const scopes = validatedCitationScopes(stored.metadata, stored.documentAst);
  if (Result.isError(scopes)) {
    return Result.err(
      new StoredDerivationRefusedError({
        message: "Stored citation scopes do not match the stored document",
        refusal: STORED_DERIVATION_REFUSAL.CITATION_SCOPES,
        cause: scopes.error,
      }),
    );
  }
  const extraction = readDocumentCitations({
    country,
    language: identity.language,
    sections: stored.sections,
    documentAst: stored.documentAst,
    citationScopes: scopes.value,
  });
  if (Result.isError(extraction)) {
    return Result.err(
      new StoredDerivationRefusedError({
        message: "Stored citation scopes do not match the stored document",
        refusal: STORED_DERIVATION_REFUSAL.CITATION_SCOPES,
        cause: extraction.error,
      }),
    );
  }
  const storedIndexes = new Set(stored.sections.map(({ index }) => index));
  if (
    extraction.value.citations.some(
      ({ sectionIndex }) =>
        sectionIndex !== null && !storedIndexes.has(sectionIndex),
    )
  ) {
    return Result.err(
      new StoredDerivationRefusedError({
        message: "A citation names no stored section",
        refusal: STORED_DERIVATION_REFUSAL.UNKEYED_CITATION,
      }),
    );
  }
  const metadata = toPlainTextMetadataObject(stored.metadata);
  if (Result.isError(metadata)) {
    return Result.err(
      new StoredDerivationRefusedError({
        message: "The stored metadata is not plain text",
        refusal: STORED_DERIVATION_REFUSAL.METADATA,
        cause: metadata.error,
      }),
    );
  }
  const decisionIdentifiers =
    "caseNumber" in identity
      ? plannedIdentifiers(
          identity,
          parsePrimaryReferenceType(identity.caseNumberType),
        ).decisionIdentifiers
      : [];
  const storedIdentifiers = decisionIdentifiersFromMetadata({
    caseNumber: stored.identity.caseNumber,
    caseNumberType: stored.identity.caseNumberType,
    ecli: stored.identity.ecli,
    identifiers: identity.identifiers,
    jurisdiction: country,
  });
  const citations = withoutSelfCitations(extraction.value.citations, [
    ...storedIdentifiers,
    ...decisionIdentifiers,
  ]);
  const planned = await planDecisionDerivations({
    citations,
    citingDecisionId: decisionId,
    polarityRules,
    result: {
      country,
      language: identity.language,
      metadata: metadata.value,
    },
    scopedDb,
    sections: stored.sections,
  });
  if (planned.isErr()) {
    return Result.err(
      new StoredDerivationRefusedError({
        message: "The stored citation plan has no graph rows",
        refusal: STORED_DERIVATION_REFUSAL.CITATION_PLAN,
        cause: planned.error,
      }),
    );
  }
  return Result.ok({
    decisionId,
    country,
    extracted: citations.length,
    ...planned.value,
  });
};

/** The citation derivation version a written plan records, as a complete write of the document records it. */
const storedCitationVersion = (plan: Pick<StoredDerivationPlan, "country">) =>
  citationExtractionVersionOf({
    country: plan.country,
    incomingCarriesDocument: true,
  });

/**
 * The versions a row holds once `writeStoredDerivationsTx` has written
 * `plan` over the row's `stored` versions: the citation derivation's as it
 * records it, and the review version where the plan restates reviews (their
 * writer records it then), else as stored.
 */
export const storedDerivationVersions = (
  plan: Pick<StoredDerivationPlan, "country" | "reviews">,
  stored: DerivedOutputVersions,
): DerivedOutputVersions => ({
  citationExtractionVersion:
    storedCitationVersion(plan) ?? stored.citationExtractionVersion,
  reviewExtractionVersion:
    plan.reviews === null
      ? stored.reviewExtractionVersion
      : CASE_LAW_REVIEW_EXTRACTION_VERSION,
});

type StoredDerivationPlan = InferOk<
  Awaited<ReturnType<typeof planStoredDerivations>>
>;

/**
 * Write a stored document's planned derivations through their owners, in a
 * transaction that holds the citation graph: its reviews
 * (`writeDecisionReviews`, which records their version), its citations
 * (`rewriteStoredDecisionCitationsTx`), and the version of the citation
 * derivation, as a complete write of the document records it. Answers the
 * versions the row then holds.
 */
export const writeStoredDerivationsTx = async (
  tx: CitationGraphTransaction<Transaction>,
  plan: StoredDerivationPlan,
  { observedAt }: { observedAt: Date },
): Promise<DerivedOutputVersions> => {
  await writeDecisionReviews(tx, {
    decisionId: plan.decisionId,
    country: plan.country,
    previousIdentity: null,
    reviews: plan.reviews,
  });
  await writeStoredCitationsTx(tx, plan, observedAt);
  const [versions] = await tx
    .select({
      citationExtractionVersion: caseLawDecisions.citationExtractionVersion,
      reviewExtractionVersion: caseLawDecisions.reviewExtractionVersion,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, plan.decisionId))
    .limit(1);
  // The watermark update this transaction made holds the row.
  return versions ?? panic("The re-derived decision row is gone");
};

export const writeStoredCitationsTx = async (
  tx: CitationGraphTransaction<Transaction>,
  plan: StoredDerivationPlan,
  observedAt: Date,
) => {
  await rewriteStoredDecisionCitationsTx(tx, {
    decisionId: plan.decisionId,
    citations: plan.citations,
    observedAt,
  });
  const citationExtractionVersion = storedCitationVersion(plan);
  if (citationExtractionVersion !== null) {
    const write = replayWrite(caseLawDecisions, {
      citationExtractionVersion,
      updatedAt: sql`${caseLawDecisions.updatedAt}`,
    });
    // audit: skip — background case-law derivation version; public data
    await tx
      .update(caseLawDecisions)
      .set(write.set)
      .where(and(write.setWhere, eq(caseLawDecisions.id, plan.decisionId)));
  }
};
