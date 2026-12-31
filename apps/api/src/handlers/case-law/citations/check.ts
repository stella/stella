import { panic, Result } from "better-result";
/**
 * Checking one sentence against the decision it cites.
 *
 * A citation arrives as written or as a link. A written reference is resolved
 * against the public corpus the way the search box and the citator resolve
 * one; a link already names its decision and is read by id. A citation that
 * names no decision here is answered as such rather than judged. When it does
 * resolve, the decision's passages go to the decision model, which says how
 * the court stands to the sentence and which passage the reading rests on.
 *
 * No generative model runs on this path. The finding is a choice among three
 * relations and one of the passages the request offered, so what comes back
 * is the court's own text and a calibrated reading, never prose about the
 * decision.
 *
 * Off unless the deployment enables `FEATURE_CITATION_CHECK` and an operator
 * grants the organization the `citation-check` feature (both gates sit on the
 * route). A deployment or organization without a decision model is refused
 * before any corpus read.
 */
import * as v from "valibot";

import { AI_FAILURE_CODES } from "@stll/api-contract";
import { namedDecisionTypeKind } from "@stll/api-contract/case-law-decision-types";
import { caseLawReadingLanguages } from "@stll/api-contract/case-law-reading-languages";
import {
  CITATION_CHECK_CLAIM_MAX_CHARS,
  CITED_AS,
} from "@stll/api-contract/citation-check";
import type { CitationCheckRefusalCode } from "@stll/api-contract/citation-check";
import type { LegalAnswerBasis } from "@stll/api-contract/legal-resolve";
import { classifyFailure } from "@stll/errors";
import type { FailureReason } from "@stll/errors";

import { checkCitationDecision } from "@/api/handlers/case-law/citations/check-decision";
import {
  answerCitedReads,
  citationCheckDecision,
  readCitedDecision,
  statedKindOfCitation,
} from "@/api/handlers/case-law/citations/check.logic";
import type {
  CitationCheckDecision,
  CitationReading,
  CitedDecisionAnswer,
  CitedDecisionRead,
} from "@/api/handlers/case-law/citations/check.logic";
import { admitLinkedClaim } from "@/api/handlers/case-law/citations/linked-claim-admission";
import { readLinkedDecision } from "@/api/handlers/case-law/citations/linked-decision";
import {
  decisionIdentityLocatorOf,
  lookupDecisionsByIdentities,
} from "@/api/handlers/case-law/decisions/lookup-by-identity";
import type { DecisionIdentityRow } from "@/api/handlers/case-law/decisions/lookup-by-identity";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import type { OrgAIConfigStatus } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type {
  HandlerConfig,
  SafeHandlerGenerator,
} from "@/api/lib/api-handlers";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import {
  readResearchDecision,
  resolveDecisionText,
} from "@/api/lib/case-law/research-answer-runner";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { CITATION_CHECK_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { allowsDerivedAi } from "@/api/lib/legal-search/corpus-source";
import {
  decisionBasis,
  documentMiss,
  requestBasis,
} from "@/api/lib/legal-search/legal-answer-basis";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import { noMatter } from "@/api/lib/usage/usage-attribution";
import { SYSTEM_ONE_SOURCE_BUDGET_CHARS } from "@/api/lib/workflow/decisions/answer-questions";
import type { AnswerSource } from "@/api/lib/workflow/decisions/answer-questions";
import { hasCustomerDecisionModel } from "@/api/lib/workflow/decisions/decision-model";
import type { DecisionModel } from "@/api/lib/workflow/decisions/decision-model";

/**
 * Why a resolved decision could not be checked. Both are properties of the
 * decision rather than of the request: a source whose terms withhold derived
 * AI use is resolved and named but never sent to a model, and a row the
 * corpus lists without holding its text has nothing to read.
 */
type CitationCheckUnavailableReason = "derived_ai_withheld" | "no_text";

/**
 * What the endpoint answers. Declared rather than inferred because an async
 * generator's return type does not survive `yield*` delegation, and the
 * client discriminates on `status`.
 */
type CitationCheckResponse =
  | {
      status: "not_found";
      /** What was read to say so. */
      basis: LegalAnswerBasis;
      /**
       * What the number holds when it holds only decisions of another kind
       * than the one cited (an Advocate General's opinion under a bare
       * number). None of them is checked; the reader can choose one by id.
       */
      heldDecisions?: CitationCheckDecision[];
    }
  | {
      /**
       * The reference names more than one decision, or a number that leaves
       * its court open: the reader chooses, and nothing is checked.
       */
      status: "ambiguous";
      candidates: CitationCheckDecision[];
      /** Present when more decisions answer than are listed. */
      candidateSet?: "truncated";
    }
  | {
      status: "unavailable";
      decision: CitationCheckDecision;
      reason: CitationCheckUnavailableReason;
    }
  | ({
      status: "checked";
      decision: CitationCheckDecision;
    } & CitationReading);

const notFound = (basis: LegalAnswerBasis): CitationCheckResponse => ({
  status: "not_found",
  basis,
});

const heldAsOtherKind = (
  rows: readonly DecisionIdentityRow[],
  basis: LegalAnswerBasis,
): CitationCheckResponse => ({
  status: "not_found",
  basis,
  heldDecisions: rows
    .slice(0, LIMITS.caseLawLookupCandidatesMax)
    .map(citationCheckDecision),
});

const ambiguous = (
  rows: readonly DecisionIdentityRow[],
  { truncated }: { truncated: boolean },
): CitationCheckResponse => ({
  status: "ambiguous",
  candidates: rows
    .slice(0, LIMITS.caseLawLookupCandidatesMax)
    .map(citationCheckDecision),
  ...(truncated || rows.length > LIMITS.caseLawLookupCandidatesMax
    ? { candidateSet: "truncated" as const }
    : {}),
});

const unavailable = (
  decision: CitationCheckDecision,
  reason: CitationCheckUnavailableReason,
): CitationCheckResponse => ({ status: "unavailable", decision, reason });

// Answered like every other AI feature without a configured model: the
// organization (or the deployment) has to configure one, so it is the
// caller's to fix, not a server failure.
const decisionModelMissing = () =>
  new HandlerError({
    code: AI_FAILURE_CODES.role_not_configured satisfies CitationCheckRefusalCode,
    status: 403,
    message:
      "Citation checks need a decision model, and none is configured " +
      "for this caller.",
  });

/**
 * The caller reads one answer whatever went wrong at the provider; the reason
 * behind it, already reported by the decision layer, grades the failure.
 */
export const citationCheckIncomplete = (reason: FailureReason) =>
  classifyFailure(
    new HandlerError({
      code: "upstream_unavailable" satisfies CitationCheckRefusalCode,
      status: 502,
      message: "The citation check did not complete",
    }),
    reason,
  );

/**
 * Whether a check may start, decided from the request context alone: an
 * unreadable AI configuration or no decision model the organization may use
 * refuses before the corpus is read.
 */
export const citationCheckAdmission = ({
  orgAIConfig,
  orgAIConfigStatus,
  hasDecisionModel = hasCustomerDecisionModel,
}: {
  orgAIConfig: OrgAIConfig | null;
  orgAIConfigStatus: OrgAIConfigStatus;
  hasDecisionModel?: typeof hasCustomerDecisionModel;
}): Result<void, HandlerError> => {
  if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
    return Result.err(storedAIConfigUnreadableError());
  }
  return hasDecisionModel(orgAIConfig)
    ? Result.ok(undefined)
    : Result.err(decisionModelMissing());
};

/**
 * What the reference answers to, across every jurisdiction whose grammar
 * claims it, in one read (`answerCitedReads`).
 */
const answerCitedDecision = async (
  caseLawDb: CaseLawPublicReadDb,
  [first, ...rest]: readonly [CitedDecisionRead, ...CitedDecisionRead[]],
  options: Parameters<typeof answerCitedReads>[2],
): Promise<CitedDecisionAnswer> => {
  const reads = [first, ...rest];
  const rows = await lookupDecisionsByIdentities({
    caseLawDb,
    // The check reads the decision for its holding, not for a reader: no
    // caller language applies.
    readingLanguages: caseLawReadingLanguages({}),
    reads: [
      {
        country: first.country,
        locator: decisionIdentityLocatorOf(first.intent),
      },
      ...rest.map(({ country, intent }) => ({
        country,
        locator: decisionIdentityLocatorOf(intent),
      })),
    ],
  });
  return answerCitedReads(reads, rows, options);
};

const checkCitationBody = v.object({
  cited: v.variant("as", [
    v.object({
      as: v.literal(CITED_AS.REFERENCE),
      /** A decision reference as prose writes it, prefix and sheet included. */
      citation: v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(LIMITS.caseLawIdentifierMaxLength),
      ),
      /**
       * The decision the reader chose among those an earlier answer listed
       * for this citation. Only a decision the citation's own read finds is
       * checked; any other answers not_found.
       */
      chosenDecisionId: v.optional(resourceIdSchema("caseLawDecision")),
    }),
    v.object({
      as: v.literal(CITED_AS.LINK),
      /** The decision the citation links to. */
      decisionId: resourceIdSchema("caseLawDecision"),
      /** The chat whose answer carries the link and the claim. */
      threadId: resourceIdSchema("chatThread"),
    }),
  ]),
  /** The sentence the decision is cited for, in any language. */
  claim: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(CITATION_CHECK_CLAIM_MAX_CHARS),
  ),
});

/** The decision to check, or the answer that leaves nothing to check. */
type CitedResolution =
  | { type: "resolved"; decision: CitationCheckDecision }
  | { type: "answered"; response: CitationCheckResponse };

const answered = (response: CitationCheckResponse): CitedResolution => ({
  type: "answered",
  response,
});

type CheckRequest = v.InferOutput<typeof checkCitationBody>;

type ResolveCitedOptions<TCited extends CheckRequest["cited"]> = {
  caseLawDb: CaseLawPublicReadDb;
  cited: TCited;
  claim: string;
};

// Each stage of a check leaves one line, so an operator can follow it from
// the citation to the reading that came back. The claim itself never appears
// in any of them.
const resolveReference = async ({
  caseLawDb,
  cited: { citation, chosenDecisionId },
  claim,
}: ResolveCitedOptions<
  Extract<CheckRequest["cited"], { as: typeof CITED_AS.REFERENCE }>
>): Promise<CitedResolution> => {
  const reads = readCitedDecision(citation);
  logger.info("case_law.citation_check.reference", {
    recognized: reads.length > 0,
    countries: reads.map((read) => read.country).join(","),
  });
  const [firstRead, ...otherReads] = reads;
  if (firstRead === undefined) {
    return answered(notFound(requestBasis("citation")));
  }
  const lookupBasis = (truncated: boolean) =>
    decisionBasis(
      reads.map(({ country }) => country).join(", "),
      truncated ? "partial" : "complete",
    );
  const statedKind = (country: CitedDecisionRead["country"]) =>
    statedKindOfCitation(claim, citation, country);
  const answer = await answerCitedDecision(
    caseLawDb,
    [firstRead, ...otherReads],
    { statedKind, chosenId: chosenDecisionId ?? null },
  );
  const linkedRead =
    answer.type === "decision"
      ? reads.find(({ country }) => country === answer.decision.country)
      : undefined;
  const linkedStated =
    linkedRead === undefined ? null : statedKind(linkedRead.country);
  logger.info("case_law.citation_check.lookup", {
    answer: answer.type,
    chosen: chosenDecisionId !== undefined,
    candidateCount: answer.type === "candidates" ? answer.candidates.length : 0,
    decisionId: answer.type === "decision" ? answer.decision.id : "",
    // A stated kind the number does not hold still links to the court's
    // own decision (the author's word for it, or another decision of the
    // case); this line keeps how often.
    statedKindUnheld:
      answer.type === "decision" &&
      linkedStated !== null &&
      namedDecisionTypeKind(answer.decision.decisionTypeKind) !== null &&
      answer.decision.decisionTypeKind !== linkedStated,
  });
  switch (answer.type) {
    case "none":
      return answered(notFound(lookupBasis(answer.truncated)));
    case "other_kind":
      return answered(
        heldAsOtherKind(answer.held, lookupBasis(answer.truncated)),
      );
    case "candidates":
      return answered(
        ambiguous(answer.candidates, { truncated: answer.truncated }),
      );
    case "decision":
      return {
        type: "resolved",
        decision: citationCheckDecision(answer.decision),
      };
    default:
      answer satisfies never;
      return panic("Unhandled cited decision answer");
  }
};

const resolveCited = async ({
  caseLawDb,
  cited,
  claim,
}: ResolveCitedOptions<CheckRequest["cited"]>): Promise<CitedResolution> => {
  switch (cited.as) {
    case CITED_AS.REFERENCE:
      return await resolveReference({ caseLawDb, cited, claim });
    case CITED_AS.LINK: {
      const decision = await readLinkedDecision(caseLawDb, cited.decisionId);
      logger.info("case_law.citation_check.link", {
        found: decision !== null,
        decisionId: cited.decisionId,
      });
      return decision === null
        ? answered(notFound(decisionBasis(cited.decisionId, "complete")))
        : { type: "resolved", decision };
    }
    default:
      cited satisfies never;
      return panic("Unhandled citation form");
  }
};

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Check one sentence against the court decision it cites. Resolves the " +
    "reference against the public case-law corpus, or reads the decision a " +
    "link names, and asks the decision " +
    "model whether the decision supports, contradicts or does not address " +
    "the sentence, with the passage the reading rests on. A bare number " +
    "cites the court's own decision; an Advocate General's opinion only " +
    "when the sentence names it. Answers not_found when no decision here " +
    "answers to the reference (with heldDecisions when the number holds " +
    "only another kind), ambiguous with the candidates when it names more " +
    "than one, and unavailable when " +
    "the decision's source withholds derived AI use or it has no readable " +
    "text. A link names the conversation it was read in, and one the caller " +
    "cannot read or that used anonymization is refused. Stores nothing.",
  // The grant an in-app AI affordance carries: a member who may read a matter
  // and spend the organization's AI on it.
  permissions: { workspace: ["read"], chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  contentDelivery: {
    type: "public",
    reason: "Returns a passage from a published court decision.",
  },
  featureAccess: { featureId: CITATION_CHECK_FEATURE_ID, type: "required" },
  // An affordance beside a sentence in the app. An agent reaches the same
  // corpus through the case-law tools and forms its own view.
  mcp: { type: "internal", reason: "search_ui" },
  access: "read",
  body: checkCitationBody,
  requiresUsage: { actionType: "case_law", serviceTier: "standard" },
  aggregateMutation: {
    type: "independent",
    reason:
      "Reads the public corpus and asks the decision model; writes only its own usage rows, with no cross-row invariant.",
  },
} satisfies HandlerConfig;

type CheckCitationDependencies = {
  /** Test seam; the public corpus reader otherwise. */
  caseLawDb?: CaseLawPublicReadDb;
  hasDecisionModel?: typeof hasCustomerDecisionModel;
  /** Test seam; the organization's resolved decision model otherwise. */
  decisionModel?: DecisionModel;
};

export const createCheckCitation = ({
  caseLawDb = caseLawPublicReadDb,
  hasDecisionModel = hasCustomerDecisionModel,
  decisionModel,
}: CheckCitationDependencies = {}) =>
  createSafeRootHandler(
    config,
    async function* ({
      body: { cited, claim },
      safeDb,
      session,
      user,
      getOrgAISettings,
    }): SafeHandlerGenerator<CitationCheckResponse> {
      const { orgAIConfig, orgAIConfigStatus } = await getOrgAISettings();
      yield* citationCheckAdmission({
        orgAIConfig,
        orgAIConfigStatus,
        hasDecisionModel,
      });
      if (cited.as === CITED_AS.LINK) {
        yield* Result.await(
          admitLinkedClaim({
            reader: {
              organizationId: session.activeOrganizationId,
              userId: user.id,
            },
            safeDb,
            threadId: cited.threadId,
          }),
        );
      }

      const startedAt = performance.now();
      const resolved = yield* Result.await(
        Result.tryPromise(
          async () => await resolveCited({ caseLawDb, cited, claim }),
        ),
      );
      if (resolved.type === "answered") {
        return Result.ok(resolved.response);
      }
      const { decision } = resolved;

      const row = yield* Result.await(
        Result.tryPromise(
          async () =>
            await caseLawDb(
              async (tx) => await readResearchDecision(tx, decision.id),
            ),
        ),
      );
      // Resolving the citation already applied the public and redistribution
      // gates, so a decision it returned that this read cannot find is a decision
      // withdrawn between the two statements.
      if (row === null) {
        return Result.ok(notFound(documentMiss(decision.id).basis));
      }
      // Sources carry different reuse terms. One whose terms withhold derived
      // AI use is resolved and named, but its text never reaches a model.
      if (row.source === null || !allowsDerivedAi(row.source.descriptor)) {
        return Result.ok(unavailable(decision, "derived_ai_withheld"));
      }

      // Whole and in reading order when it fits the budget, which a judgment
      // usually does; only a longer decision is cut to the passages the
      // corpus index ranks against the claim.
      const text = yield* Result.await(
        Result.tryPromise(
          async () =>
            await resolveDecisionText(
              row,
              [{ question: claim }],
              caseLawDb,
              SYSTEM_ONE_SOURCE_BUDGET_CHARS,
            ),
        ),
      );
      const sources: AnswerSource[] =
        text.kind === "none"
          ? []
          : text.passages.map((passage) => ({
              id: passage.anchorId,
              text: passage.excerpt,
            }));
      if (sources.length === 0) {
        return Result.ok(unavailable(decision, "no_text"));
      }

      const checked = await checkCitationDecision({
        orgAIConfig,
        claim,
        // The app knows the reader's locale, not the language the sentence is
        // written in, so the claim is read in the decision's language.
        claimLanguage: row.language,
        decision: {
          caseNumber: row.caseNumber,
          country: row.country,
          court: row.court,
          decisionDate: decision.decisionDate,
          decisionTypeKind: decision.decisionTypeKind,
          language: row.language,
        },
        sources,
        client: decisionModel,
        usageMetering: {
          actionType: "case_law",
          serviceTier: "standard",
          organizationId: session.activeOrganizationId,
          userId: user.id,
          workspaceId: noMatter("public_corpus"),
          safeDb,
          callId: Bun.randomUUIDv7(),
        },
      });
      // The claim is the member's own prose and never reaches a log line;
      // the decision log records the reading and what it cost.
      logger.info("case_law.citation_check.decided", {
        decisionId: row.id,
        model: checked.model ?? "",
        outcome:
          checked.result.type === "read"
            ? checked.result.reading.relation
            : checked.result.reason,
        passageCount: sources.length,
        totalMs: Math.round(performance.now() - startedAt),
      });
      switch (checked.result.type) {
        case "read":
          return Result.ok({
            status: "checked",
            decision,
            relation: checked.result.reading.relation,
            probability: checked.result.reading.probability,
            confidence: checked.result.reading.confidence,
            passage: checked.result.reading.passage,
          });
        case "failed":
          return Result.err(
            checked.result.reason === "no_model"
              ? decisionModelMissing()
              : citationCheckIncomplete(checked.result.failureReason),
          );
        default:
          checked.result satisfies never;
          return panic("Unhandled citation check result");
      }
    },
  );

const checkCitation = createCheckCitation();

export default checkCitation;
