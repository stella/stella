import { Result, TaggedError } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";

import type {
  DecisionTextIncompleteReason,
  DecisionTextWithheldReason,
} from "@stll/api-contract/case-law-text-field";
import { declareFingerprintFields } from "@stll/errors";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { citationTextRevisionFingerprintSql } from "@/api/lib/case-law/citation-text-revision";
import { decisionTextShownSql } from "@/api/lib/case-law/decision-text-availability";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution-sql";
import { decisionTextWithheldReason } from "@/api/lib/legal-search/corpus-source";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

class DecisionTextCompletionReadError extends TaggedError(
  "DecisionTextCompletionReadError",
)<{ message: string; reason: "gate_failed"; cause: unknown }> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const completionReadFailure = failureSink({
  event: "case_law.decision_text.completion_read_failed",
  expected: [],
});

/** Completion I/O failures remove text while retaining the prepared metadata. */
export const readDecisionTextCompletionSafely = async <T>(
  readCurrent: () => Promise<T>,
) =>
  Result.tryPromise({
    try: readCurrent,
    catch: (cause) => {
      const error = new DecisionTextCompletionReadError({
        message: "Decision text completion read failed",
        reason: "gate_failed",
        cause,
      });
      observeFailure(error, { sink: completionReadFailure });
      return error;
    },
  });

type DecisionTextCompletionInput = {
  country: string;
  redistributable: boolean;
  textRevisionFingerprint: string;
  documentUrl: string | null;
  descriptor: Pick<CorpusSourceDescriptor, "allowsDerivedAi"> | null;
  textShown: boolean;
};

/** Both phases bind country, document identity and source disposition to the publication gate. */
export const decisionTextCompletionOf = ({
  country,
  redistributable,
  textRevisionFingerprint,
  documentUrl,
  descriptor,
  textShown,
}: DecisionTextCompletionInput) => ({
  textRevisionFingerprint,
  textShown,
  textEligibilityFingerprint: JSON.stringify([
    country,
    textRevisionFingerprint,
    documentUrl,
    redistributable,
    decisionTextWithheldReason(descriptor),
    textShown,
  ]),
  textWithheldReason: decisionTextWithheldReason(descriptor),
  textIncompleteReason: redistributable
    ? null
    : ("redistribution_withheld" as const),
});

// The view enforces publication, so an unpublished or deleted row is absent
// at completion; a row whose source withdrew redistribution is still read,
// and says so.
export const decisionTextCompletionColumns = {
  country: publishedCaseLawDecisions.country,
  redistributable: sql<boolean>`${redistributableCaseLawSourceFor(caseLawSources.descriptor)}`,
  documentUrl: publishedCaseLawDecisions.documentUrl,
  textRevisionFingerprint: citationTextRevisionFingerprintSql({
    contentHash: publishedCaseLawDecisions.contentHash,
    sections: publishedCaseLawDecisions.sections,
  }),
  descriptor: caseLawSources.descriptor,
};

export const decisionTextCompletionGate = sql`(
  ${redistributableCaseLawSourceFor(caseLawSources.descriptor)}
)`;

export type DecisionTextCompletionSnapshot = ReturnType<
  typeof decisionTextCompletionOf
>;

type DecisionTextCompletionCheck =
  | { type: "eligible" }
  | { type: "withheld"; reason: DecisionTextWithheldReason }
  | {
      type: "incomplete";
      reason: DecisionTextIncompleteReason;
    };

/** A current source denial takes precedence over a revision mismatch. */
export const checkDecisionTextCompletion = (
  expectedFingerprint: string,
  current: DecisionTextCompletionSnapshot | undefined,
): DecisionTextCompletionCheck => {
  if (
    current === undefined ||
    // A read prepared while the text was already not shown carries none, so
    // only a change since then holds it back.
    (!current.textShown &&
      current.textEligibilityFingerprint !== expectedFingerprint)
  ) {
    return { type: "incomplete", reason: "not_served" };
  }
  if (current.textIncompleteReason !== null) {
    return { type: "incomplete", reason: current.textIncompleteReason };
  }
  if (current.textWithheldReason !== null) {
    return { type: "withheld", reason: current.textWithheldReason };
  }
  if (current.textEligibilityFingerprint !== expectedFingerprint) {
    return { type: "incomplete", reason: "text_changed" };
  }
  return { type: "eligible" };
};

type ReadDecisionTextCompletionsOptions = {
  tx: CaseLawPublicReadTransaction;
  decisionIds: readonly SafeId<"caseLawDecision">[];
  countries: readonly string[];
};

/**
 * Read every text-return gate for one caller-bounded batch from one snapshot.
 * A published decision whose text is not shown is still served by its
 * identity, so it has a snapshot that says so.
 */
export const readDecisionTextCompletions = async ({
  tx,
  decisionIds,
  countries,
}: ReadDecisionTextCompletionsOptions): Promise<
  Map<string, DecisionTextCompletionSnapshot>
> => {
  if (decisionIds.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({
      id: publishedCaseLawDecisions.id,
      ...decisionTextCompletionColumns,
      textShown: decisionTextShownSql(publishedCaseLawDecisions),
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      and(
        inArray(publishedCaseLawDecisions.id, [...decisionIds]),
        inArray(publishedCaseLawDecisions.country, [...countries]),
      ),
    )
    .limit(decisionIds.length);
  return new Map(
    rows.map((row) => [String(row.id), decisionTextCompletionOf(row)]),
  );
};

type ReadDecisionTextCompletionOptions = Omit<
  ReadDecisionTextCompletionsOptions,
  "decisionIds"
> & {
  decisionId: SafeId<"caseLawDecision">;
};

/** A single-decision read delegates to the same bounded completion owner. */
export const readDecisionTextCompletion = async ({
  tx,
  decisionId,
  countries,
}: ReadDecisionTextCompletionOptions): Promise<
  DecisionTextCompletionSnapshot | undefined
> =>
  (
    await readDecisionTextCompletions({
      tx,
      decisionIds: [decisionId],
      countries,
    })
  ).get(String(decisionId));

export const decisionTextCompletionReasons = (
  completion: DecisionTextCompletionCheck,
) => ({
  textWithheldReason: completion.type === "withheld" ? completion.reason : null,
  textIncompleteReason:
    completion.type === "incomplete" ? completion.reason : null,
});
