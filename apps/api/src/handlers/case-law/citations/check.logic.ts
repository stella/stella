/**
 * Reading a citation as prose writes it, and shaping what the check answers.
 *
 * Nothing here touches a database, a corpus index or a model: the identifier
 * is normalized with the readers the search box and the citator already use,
 * and the model's answer is turned into a response. Both halves are the parts
 * with rules, so both are testable without a deployment.
 *
 * A prose citation is not a box entry. It carries the word the court prints
 * before the number (`sp. zn.`, `č. j.`) and often the sheet number of the
 * file (`-130`), which names a page and not the decision. Those two are
 * stripped by their owning readers before a docket grammar sees anything.
 */

import { panic } from "better-result";

import { normalizeCountry } from "@stll/agent-input";
import { namedDecisionTypeKind } from "@stll/api-contract/case-law-decision-types";
import {
  PUBLIC_CASE_LAW_COUNTRIES,
  publicCaseLawCountry,
} from "@stll/api-contract/case-law-launch-readiness";
import type { PublicCaseLawCountry } from "@stll/api-contract/case-law-launch-readiness";
import { CITATION_RELATION_UNCERTAIN } from "@stll/api-contract/citation-check";
import type {
  CheckedDocument,
  CitationRelation,
  CitationRelationReading,
} from "@stll/api-contract/citation-check";
import {
  DECISION_IDENTITY_READ,
  decisionIdentityAnswer,
  decisionReferenceContext,
  parseDecisionQuery,
  resolveDecisionIdentity,
} from "@stll/api-contract/decision-query-intent";
import type {
  DecisionIdentifierIntent,
  DecisionIdentityAnswer,
} from "@stll/api-contract/decision-query-intent";
import {
  referenceTokenStart,
  type StatedDecisionKind,
  statedDecisionKindBefore,
} from "@stll/api-contract/decision-stated-kind";
import { decisionDocketGrammarForCountry } from "@stll/case-law-ingestion-core/adapter-manifest";
import { pushEach } from "@stll/collections";
import type { FailureReason } from "@stll/errors";
import { stripCitationPrefix } from "@stll/legal-ast/citation-prefix";

import type { DecisionIdentityRow } from "@/api/handlers/case-law/decisions/lookup-by-identity";
import { NO_SOURCE } from "@/api/lib/workflow/decisions/answer-questions";
import type { AnswerSource } from "@/api/lib/workflow/decisions/answer-questions";
import type { Decision } from "@/api/lib/workflow/decisions/decide";
import type { ChoiceAnswer } from "@/api/lib/workflow/decisions/system-one";

type RelationRubric = {
  /** Whose position is judged, and what in the text is not that position. */
  judge: string;
  criteria: Record<CitationRelation, string>;
  /** What the `where` question offers when no listed passage carries the reading. */
  noPassage: string;
};

/**
 * The rubric each relation is judged by, written for the lawyer whose
 * sentence is being checked rather than for the model's convenience. Total
 * over the shared vocabulary, so a relation added to the contract has no
 * criterion until someone writes one, and over whose voice the text speaks
 * in: an Advocate General's opinion is not the court's position.
 */
export const CITATION_RELATION_RUBRICS = {
  decision: {
    judge:
      "Judge the court's own holding and reasoning in `passages`. What a party submitted, or what a lower court held and this decision merely recounts, is not this court's position.",
    criteria: {
      supports:
        "The decision's own reasoning or holding states what `claim` says. The court says it itself; a party's submission or a lower court's reasoning that the decision merely reports is not the court saying it.",
      contradicts:
        "The decision states the opposite of `claim`, or rejects the proposition `claim` makes. A narrower rule than `claim` asserts, or an exception the claim ignores, contradicts it.",
      does_not_address:
        "The decision does not deal with the point `claim` makes. It may concern a neighbouring question, or mention the subject without ruling on it.",
    },
    noPassage: "No listed passage carries the court's treatment of `claim`.",
  },
  opinion: {
    judge:
      "`decision` is an opinion, not a judgment. Judge the opinion's own position in `passages`: what its author argues or proposes. It is never the court's position, and what a party submitted or a court held and the opinion merely recounts is not the opinion's position.",
    criteria: {
      supports:
        "The opinion's own reasoning or proposal states what `claim` says. Its author says it; a party's submission or a court's ruling that the opinion merely reports is not the opinion saying it.",
      contradicts:
        "The opinion states the opposite of `claim`, or rejects the proposition `claim` makes. A narrower rule than `claim` asserts, or an exception the claim ignores, contradicts it.",
      does_not_address:
        "The opinion does not deal with the point `claim` makes. It may concern a neighbouring question, or mention the subject without taking a position on it.",
    },
    noPassage: "No listed passage carries the opinion's treatment of `claim`.",
  },
  document: {
    judge:
      "Judge what the document itself states in `passages`. What a party submitted, or what another body held and this document merely recounts, is not the document's own position.",
    criteria: {
      supports:
        "The document's own text states what `claim` says. A submission or another body's reasoning that the document merely reports is not the document saying it.",
      contradicts:
        "The document states the opposite of `claim`, or rejects the proposition `claim` makes. A narrower rule than `claim` asserts, or an exception the claim ignores, contradicts it.",
      does_not_address:
        "The document does not deal with the point `claim` makes. It may concern a neighbouring question, or mention the subject without taking a position on it.",
    },
    noPassage: "No listed passage carries the document's treatment of `claim`.",
  },
} as const satisfies Record<CheckedDocument, RelationRubric>;

/**
 * One corpus a cited identifier is looked up in. A bare docket can be
 * well-formed in more than one admitted jurisdiction, and which corpus holds
 * the decision is the answer, not the order the grammars are declared in.
 */
export type CitedDecisionRead = {
  country: PublicCaseLawCountry;
  intent: DecisionIdentifierIntent;
};

/** The alpha-3 an ECLI's own country field names, when a corpus here holds it. */
const ecliCountry = (ecli: string): PublicCaseLawCountry | null => {
  const field = ecli.split(":")[1];
  if (field === undefined) {
    return null;
  }
  // `EU` is not an ISO code but is a corpus of its own, so it is admitted by
  // name before the ISO reader, which would reject it.
  const named = publicCaseLawCountry(field);
  if (named !== null) {
    return named;
  }
  const read = normalizeCountry(field, { spelling: "alpha-3" });
  return read.ok ? publicCaseLawCountry(read.value.alpha3) : null;
};

/**
 * The corpora a prose citation is looked up in; empty when nothing in it is
 * an identifier a corpus here could hold.
 *
 * An ECLI is read first: it carries its own country, so no docket grammar has
 * to claim it. Passing `grammar: null` asks the shared reader for that alone.
 */
export const readCitedDecision = (citation: string): CitedDecisionRead[] => {
  // The sheet stays: each grammar reads it as the decision's selector, so a
  // file holding several decisions answers with the one the sheet names.
  const bare = stripCitationPrefix(citation).trim();
  const structured = parseDecisionQuery(bare, { grammar: null });
  if (structured.type === "identifier" && structured.kind === "ecli") {
    const country = ecliCountry(structured.value);
    return country === null ? [] : [{ country, intent: structured }];
  }

  const reads: CitedDecisionRead[] = [];
  for (const country of PUBLIC_CASE_LAW_COUNTRIES) {
    const intent = parseDecisionQuery(bare, {
      grammar: decisionDocketGrammarForCountry(country),
    });
    if (intent.type === "identifier" && intent.kind === "docket") {
      reads.push({ country, intent });
    }
  }
  return reads;
};

/**
 * Any run of spacing (a no-break space, a wrapped line) as one space, and any
 * dash as a hyphen: a document prints `C‑131/12` with a no-break hyphen
 * where the citation may carry a plain one.
 */
const singleSpaced = (text: string): string =>
  text.replace(/\s+/gu, " ").replace(/\p{Pd}/gu, "-");

// Any dash: a document may print `T–812/95` with an en dash.
const REFERENCE_CHARACTER = /[\p{L}\p{N}/\p{Pd}]/u;

/** Whether `text` ends inside an open parenthesis or bracket. */
const insideBrackets = (text: string): boolean => {
  let depth = 0;
  for (const character of text) {
    if (character === "(" || character === "[") {
      depth += 1;
    } else if ((character === ")" || character === "]") && depth > 0) {
      depth -= 1;
    }
  }
  return depth > 0;
};

/**
 * Every place `citation` stands in `text` as a whole reference: `812/95` is
 * not the end of `T-812/95`.
 */
const referencesAt = (text: string, citation: string): number[] => {
  const found: number[] = [];
  for (
    let at = text.indexOf(citation);
    at !== -1;
    at = text.indexOf(citation, at + 1)
  ) {
    const before = at === 0 ? undefined : text.at(at - 1);
    const after = text.at(at + citation.length);
    if (
      (before === undefined || !REFERENCE_CHARACTER.test(before)) &&
      (after === undefined || !REFERENCE_CHARACTER.test(after))
    ) {
      found.push(at);
    }
  }
  return found;
};

/**
 * A citation's words before its reference, as the country's docket grammar
 * reads it: the reference begins at its senate or register (`III CZP 29/05`,
 * `I. ÚS 1234/20`), whose words state no kind. Where the grammar does not
 * read it (an ECLI), the words before the first reference token.
 */
const wordsBeforeReference = (
  cited: string,
  country: PublicCaseLawCountry,
): string => {
  const context = decisionReferenceContext(cited, {
    grammar: decisionDocketGrammarForCountry(country),
  });
  if (context !== null) {
    return context.before;
  }
  const reference = referenceTokenStart(cited);
  return reference === -1 ? cited : cited.slice(0, reference);
};

/**
 * The kind the claim states for the decision it cites, read in one country's
 * grammar from the words before the citation's reference: its own (`rozsudek
 * ze dne 9. 6. 2021, sp. zn. 21 Cdo 1234/2020`) and the claim's just before
 * it (`Opinion of Advocate General Kokott in C-131/12`) as one text. Each
 * corpus reads it in its own grammar: one country's docket may begin at a
 * word another country's citation states its kind with (`Opinion 2/13`).
 * A claim that cites the same reference more than once states a kind only
 * where every mention states it: a bare mention names the number's own
 * decision (`In C-131/12, the Court departed from the Opinion … in
 * C-131/12`). A later bare mention inside a parenthesis points back to the
 * one before (`The order in T-12/20 dismissed the action (see T-12/20, para.
 * 15)`) and names nothing of its own. Null when no kind is written there.
 */
export const statedKindOfCitation = (
  claim: string,
  citation: string,
  country: PublicCaseLawCountry,
): StatedDecisionKind | null => {
  const cited = singleSpaced(citation).trim();
  if (cited === "") {
    return null;
  }
  const text = singleSpaced(claim);
  const own = wordsBeforeReference(cited, country);
  const mentions = referencesAt(text, cited);
  if (mentions.length === 0) {
    return statedDecisionKindBefore(own);
  }
  const kinds = new Set(
    mentions.flatMap((at, index) => {
      const before = text.slice(0, at);
      const kind = statedDecisionKindBefore(`${before}${own}`);
      const pointsBack = index > 0 && kind === null && insideBrackets(before);
      return pointsBack ? [] : [kind];
    }),
  );
  const [kind] = kinds;
  return kinds.size === 1 ? (kind ?? null) : null;
};

/**
 * What a citation answers to: the one decision to check, the decisions the
 * reader has to choose between, only decisions of another kind than the one
 * named (an Advocate General's opinion under a bare number), or nothing.
 */
export type CitedDecisionAnswer =
  | { type: "decision"; decision: DecisionIdentityRow }
  | {
      type: "candidates";
      candidates: DecisionIdentityRow[];
      /** Whether a read was cut before it reached every holder. */
      truncated: boolean;
    }
  | { type: "other_kind"; held: DecisionIdentityRow[]; truncated: boolean }
  /** `truncated`: a read was cut before it reached every holder. */
  | { type: "none"; truncated: boolean };

/**
 * The answer across every jurisdiction the citation reads in, each answered
 * by `decisionIdentityAnswer`. One decision in one corpus is checked; a
 * reference that answers in more than one corpus, or offers candidates in
 * any, is a choice the reader makes, never one the check makes for them.
 * Decisions of another kind are reported only where no corpus holds one of
 * the kind named.
 */
const combineCitedDecisionAnswers = (
  answers: readonly DecisionIdentityAnswer<DecisionIdentityRow>[],
): CitedDecisionAnswer => {
  const found: DecisionIdentityRow[] = [];
  const held: DecisionIdentityRow[] = [];
  let offered = false;
  let truncated = false;
  for (const answer of answers) {
    switch (answer.type) {
      case "none":
        truncated ||= answer.read === DECISION_IDENTITY_READ.TRUNCATED;
        break;
      case "decision":
        found.push(answer.decision);
        break;
      case "candidates":
        offered = true;
        truncated ||= answer.reason === "candidate_limit";
        pushEach(found, answer.candidates);
        break;
      case "other_kind":
        pushEach(held, answer.held);
        break;
      default:
        answer satisfies never;
        return panic("Unhandled decision identity answer");
    }
  }
  const [only, ...rest] = found;
  if (only === undefined) {
    return held.length > 0
      ? { type: "other_kind", held, truncated }
      : { type: "none", truncated };
  }
  // A corpus whose read was cut may hold another decision of the number.
  return rest.length === 0 && !offered && !truncated
    ? { type: "decision", decision: only }
    : { type: "candidates", candidates: found, truncated };
};

/** Every decision an answer lists for the reader: to check, choose or name. */
const listedDecisions = (
  answer: CitedDecisionAnswer,
): readonly DecisionIdentityRow[] => {
  switch (answer.type) {
    case "none":
      return [];
    case "decision":
      return [answer.decision];
    case "candidates":
      return answer.candidates;
    case "other_kind":
      return answer.held;
    default:
      answer satisfies never;
      return panic("Unhandled cited decision answer");
  }
};

type AnswerCitedReadsOptions = {
  /**
   * The kind the claim states for the citation as each country's grammar
   * reads it (`statedKindOfCitation`).
   */
  statedKind: (country: PublicCaseLawCountry) => StatedDecisionKind | null;
  /**
   * The decision the reader chose among those the citation names (a
   * candidate, or a decision of another kind it holds). Only a decision the
   * answer lists can be chosen.
   */
  chosenId: string | null;
};

/** The decisions an identity answer offers as the one cited. */
const offeredDecisions = (
  answer: DecisionIdentityAnswer<DecisionIdentityRow>,
): readonly DecisionIdentityRow[] => {
  switch (answer.type) {
    case "decision":
      return [answer.decision];
    case "candidates":
      return answer.candidates;
    case "none":
    case "other_kind":
      return [];
    default:
      answer satisfies never;
      return panic("Unhandled decision identity answer");
  }
};

/**
 * What the reference answers to, given the rows a lookup found for its
 * reads. Each jurisdiction's rows are resolved by the identity owner
 * (`resolveDecisionIdentity`, `decisionIdentityAnswer`), the same that
 * answers the resolver, under that jurisdiction's own reading. Where one
 * corpus holds the kind the claim states, another corpus's decision of
 * another kind is not offered beside it: the identity owner answers with
 * that only when its own corpus holds nothing of the kind stated.
 */
export const answerCitedReads = (
  reads: readonly CitedDecisionRead[],
  rows: readonly DecisionIdentityRow[],
  { statedKind, chosenId }: AnswerCitedReadsOptions,
): CitedDecisionAnswer => {
  const answered = reads.map(({ country, intent }) => {
    const own = rows.filter((row) => row.country === country);
    const stated = statedKind(country);
    return {
      stated,
      answer: decisionIdentityAnswer(
        resolveDecisionIdentity(intent, own, {
          exactIdentityRead: own.at(0)?.exactIdentityRead,
          statedKind: stated,
        }),
        {
          // A citation names its decision by number alone.
          constrained: false,
          identifier: intent,
        },
      ),
    };
  });
  type Answered = (typeof answered)[number];
  const ofStatedKind = ({ stated, answer }: Answered) =>
    stated !== null &&
    offeredDecisions(answer).some(
      ({ decisionTypeKind }) => decisionTypeKind === stated,
    );
  // A decision of unrecorded kind may be of the kind stated, and a cut read
  // may hold one past where it stopped, so neither is set aside.
  const mayBeOfStatedKind = (read: Answered) =>
    offeredDecisions(read.answer).length === 0 ||
    ofStatedKind(read) ||
    (read.answer.type === "candidates" &&
      read.answer.reason === "candidate_limit") ||
    offeredDecisions(read.answer).some(
      ({ decisionTypeKind }) =>
        namedDecisionTypeKind(decisionTypeKind) === null,
    );
  const kept = answered.some(ofStatedKind)
    ? answered.filter(mayBeOfStatedKind)
    : answered;
  const combined = combineCitedDecisionAnswers(
    kept.map(({ answer }) => answer),
  );
  if (chosenId === null) {
    return combined;
  }
  // Only what the reader was shown can be chosen.
  const chosen = listedDecisions(combined).find(
    ({ id }) => String(id) === chosenId,
  );
  return chosen === undefined
    ? {
        type: "none",
        truncated: combined.type !== "decision" && combined.truncated,
      }
    : { type: "decision", decision: chosen };
};

/**
 * A decision as the check names it. `country` and `language` are here for the
 * decision route, which is keyed by both: without them a caller could print
 * the case number but not link to what it names.
 */
export type CitationCheckDecision = Pick<
  DecisionIdentityRow,
  | "id"
  | "caseNumber"
  | "country"
  | "court"
  | "courtAbbreviation"
  | "decisionDate"
  | "language"
  | "languageAlternates"
  | "slug"
  | "decisionTypeKind"
>;

export const citationCheckDecision = (
  row: DecisionIdentityRow,
): CitationCheckDecision => ({
  id: row.id,
  caseNumber: row.caseNumber,
  country: row.country,
  court: row.court,
  courtAbbreviation: row.courtAbbreviation,
  decisionDate: row.decisionDate,
  decisionTypeKind: row.decisionTypeKind,
  language: row.language,
  languageAlternates: row.languageAlternates,
  slug: row.slug,
});

export type CitationReading = {
  relation: CitationRelationReading;
  /** Probability of the relation the model chose; null when it is uncertain. */
  probability: number | null;
  /** The model's confidence; null when it declined to answer. */
  confidence: number | null;
  passage: { anchor: string; text: string } | null;
};

/**
 * Why a reading could not be made at all. A refusal or an answer under the
 * floor is a reading ("uncertain"); these are not.
 */
type CitationReadingFailure =
  { reason: "no_model" } | { reason: "failed"; failureReason: FailureReason };

type ReadCitationRelationOptions = {
  relation: Decision<ChoiceAnswer<CitationRelation>>;
  /** The where-question's decision; null when it was not asked. */
  where: Decision<ChoiceAnswer> | null;
  sources: readonly AnswerSource[];
};

/**
 * The decision model's two answers as one reading.
 *
 * Below the confidence floor, or when the model declines, the relation is
 * reported as uncertain: a reader deciding whether to open the decision is
 * better served by that than by a label the model did not earn. A passage is
 * named only when the where-question was decided on one the request offered.
 */
export const readCitationRelation = ({
  relation,
  sources,
  where,
}: ReadCitationRelationOptions):
  | { type: "read"; reading: CitationReading }
  | ({ type: "failed" } & CitationReadingFailure) => {
  const passage = (() => {
    if (where?.state !== "decided" || where.answer.choice === NO_SOURCE) {
      return null;
    }
    const chosen = sources.find((source) => source.id === where.answer.choice);
    return chosen === undefined
      ? panic("The decision model chose a passage the request did not offer")
      : { anchor: chosen.id, text: chosen.text };
  })();
  if (relation.state === "decided") {
    return {
      type: "read",
      reading: {
        relation: relation.answer.choice,
        probability: relation.probability,
        confidence: relation.confidence,
        passage,
      },
    };
  }
  switch (relation.reason) {
    case "below-floor":
    case "refusal":
      return {
        type: "read",
        reading: {
          relation: CITATION_RELATION_UNCERTAIN,
          probability: null,
          confidence: relation.confidence,
          passage: null,
        },
      };
    case "no-backend":
      return { type: "failed", reason: "no_model" };
    case "failed":
      return {
        type: "failed",
        reason: "failed",
        failureReason: relation.failureReason,
      };
    default:
      relation satisfies never;
      return panic("Unhandled undecided citation reading");
  }
};
