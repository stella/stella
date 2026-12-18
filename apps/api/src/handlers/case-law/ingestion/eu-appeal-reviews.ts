import { panic } from "better-result";
import * as v from "valibot";

import type { DecisionReviewLink } from "@stll/api-contract/case-law-reviews";
import { docketFamilyKeyOf } from "@stll/api-contract/decision-docket-reference";
import type { EcjNoticeFacts } from "@stll/case-law-parsers/eu-ecj-notice";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import { isNoticeOfWork } from "@/api/lib/case-law/notice-modified-at";

import { decisionCitationKeyOf } from "./citation-extractor";
import { celexToCaseNumber } from "./eu-case-number";
import { REVIEW_EXTRACTION_VERSIONS } from "./review-outcomes";

/**
 * An EU docket's key, from the one owner every `citation_key` writer uses,
 * or null for a text that names no docket.
 */
const docketKeyOf = (docket: string) =>
  decisionCitationKeyOf({
    caseNumber: docket,
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    country: "EU",
  });

/** The key a review row stores for a docket read from the Court's data. */
const storedDocketKeyOf = (docket: string) =>
  docketKeyOf(docket) ?? panic("An EU docket read from a notice has no key");

/**
 * Court of Justice appeals and reviews of General Court rulings, read only
 * from the Court's structured data in the Cellar branch notice: its relations
 * to the reviewed ruling and the procedure's outcome codes. The notice is the
 * same for every language version, and no text of the decision is read, so
 * every version gives the same answer.
 */

type Outcome = DecisionReviewLink["outcome"];
type EvidenceStatus = DecisionReviewLink["evidenceStatus"];
type Relation = Exclude<keyof EcjNoticeFacts["reviewRelations"], "work">;
const RELATIONS = [
  "confirms",
  "declaresVoid",
  "amends",
] as const satisfies readonly Relation[];

/**
 * The procedure results the Court records on an appeal (`PVOI=…`) or review
 * (`REEX=…`): obtained, dismissed as unfounded, dismissed as inadmissible,
 * no need to adjudicate. Any other result is unknown and settles nothing.
 */
const PROCEDURE_RESULTS = ["OB", "RF", "RI", "NL"] as const;
type ProcedureResult = (typeof PROCEDURE_RESULTS)[number];
const isProcedureResult = (value: string): value is ProcedureResult =>
  PROCEDURE_RESULTS.some((result) => result === value);

/**
 * The results the appeal and review codes record, or null when any code
 * records a result that is not a known one.
 */
const procedureResults = (
  codes: readonly string[],
): ReadonlySet<ProcedureResult> | null => {
  const results = new Set<ProcedureResult>();
  for (const code of codes) {
    const groups = /^(?<family>[^=]*)=(?<result>.*)$/u.exec(code)?.groups;
    const result = groups?.["result"];
    if (result === undefined) {
      continue;
    }
    if (!isProcedureResult(result)) {
      return null;
    }
    if (groups?.["family"] === "PVOI" || groups?.["family"] === "REEX") {
      results.add(result);
    }
  }
  return results;
};

/**
 * The outcome the notice states for one reviewed ruling.
 *
 * - Declared void, and a code says the appeal succeeded or the notice
 *   records no result: set aside, in whole or in part. The relation does not
 *   tell which, so neither "overturned" nor "partly" is said. Results that
 *   never say it succeeded (no need to adjudicate, dismissals) contradict the
 *   relation.
 * - Only confirmed, with at least one code and every code a dismissal:
 *   upheld.
 * - Anything else is unknown; a relation the codes contradict is a conflict.
 */
const noticeOutcome = ({
  relations,
  codes,
}: {
  relations: ReadonlySet<Relation>;
  codes: readonly string[];
}): { outcome: Outcome; evidenceStatus: EvidenceStatus } => {
  const unknown = {
    outcome: "unknown",
    evidenceStatus: "metadata_only",
  } as const;
  const results = procedureResults(codes);
  if (results === null || relations.size !== 1) {
    return unknown;
  }
  const dismissed =
    results.size > 0 &&
    [...results].every((result) => result === "RF" || result === "RI");
  const obtained = results.has("OB");
  if (relations.has("declaresVoid")) {
    return obtained || results.size === 0
      ? {
          outcome: "set_aside_in_whole_or_part",
          evidenceStatus: "metadata_only",
        }
      : { outcome: "unknown", evidenceStatus: "conflict" };
  }
  if (relations.has("confirms")) {
    if (obtained) {
      return { outcome: "unknown", evidenceStatus: "conflict" };
    }
    return dismissed
      ? { outcome: "upheld", evidenceStatus: "metadata_only" }
      : unknown;
  }
  return unknown;
};

const relations = v.array(v.string());
const notice = v.object({
  celex: v.string(),
  reviewRelations: v.object({
    work: relations,
    confirms: relations,
    declaresVoid: relations,
    amends: relations,
  }),
  procedureType: v.optional(v.array(v.object({ code: v.string() })), []),
  // The Office's whole title record: the label line, parties, subject chain
  // and case designation. `title` holds only the label line, which names
  // neither a reviewed ruling nor the act's own form.
  noticeTitle: v.optional(v.array(v.string()), []),
  caseIdentifier: v.optional(v.array(v.string()), []),
});
type Notice = v.InferOutput<typeof notice>;

const GENERAL_COURT_CELEX = /^6\d{4}T[JO]\d{4}(?:\(\d+\))?$/u;

/**
 * The dashes a docket is printed with (hyphen-minus, non-breaking hyphen,
 * en dash, minus sign, hyphen), as the members of a character class. Every
 * docket pattern here takes them from this one place.
 */
const DASHES = String.raw`\-‑–−‐`;
const DASH = `[${DASHES}]`;

const GENERAL_COURT_DOCKET = new RegExp(
  String.raw`\bT\s*${DASH}\s*0*(?<number>\d{1,4})\s*\/\s*(?<year>\d{2})\b`,
  "gu",
);
const GENERAL_COURT_ECLI =
  /\b(?:ECLI:)?EU:T:(?<year>\d{4}):(?<number>\d{1,6})\b/gu;
/**
 * A docket and the ECLI printed as its own, `T-134/25, EU:T:2026:35`, also
 * with a note between them (`not published`). A bracket or the next part of
 * the title ends the pair.
 */
const GENERAL_COURT_DOCKET_WITH_ECLI = new RegExp(
  String.raw`${GENERAL_COURT_DOCKET.source}(?:,[^()#,]{0,40})?,\s*(?<ecli>(?:ECLI:)?EU:T:\d{4}:\d{1,6})\b`,
  "u",
);

type Target = {
  key: string;
  relations: Set<Relation>;
  /** Distinct acts share the docket: no answer is read for it. */
  ambiguous: boolean;
};

/** The General Court rulings the notice relates this work to, by docket. */
const relationTargets = (reviewRelations: Notice["reviewRelations"]) => {
  const targets = new Map<string, Target>();
  for (const relation of RELATIONS) {
    for (const key of reviewRelations[relation]) {
      if (!GENERAL_COURT_CELEX.test(key)) {
        continue;
      }
      const docket = celexToCaseNumber(key);
      const previous = targets.get(docket);
      if (previous === undefined) {
        targets.set(docket, {
          key,
          relations: new Set([relation]),
          ambiguous: false,
        });
        continue;
      }
      previous.relations.add(relation);
      // The storage identity is a docket. Never choose between distinct acts on it.
      if (previous.key !== key) {
        previous.key = storedDocketKeyOf(docket);
        previous.ambiguous = true;
      }
    }
  }
  return targets;
};

const marksOwnDocket = (text: string, own: string, form: RegExp) =>
  [
    ...text.matchAll(
      new RegExp(
        String.raw`\bC\s*${DASH}\s*\d+\/\d{2}(?=${form.source})`,
        "gu",
      ),
    ),
  ].some((match) => {
    const key = docketKeyOf(match[0]);
    return key !== null && key === docketKeyOf(own);
  });

/** The own docket marked as a review: `C-108/26 RX`, `C-579/12 RX-II`. */
const REVIEW_FORM = new RegExp(
  String.raw`\s+RX(?:${DASH}II)?(?![\w(${DASHES}])`,
  "u",
);

/**
 * An order beside the appeal on its docket: costs (`-DEP`), rectification
 * (`-REC`), interpretation (`-INT`), revision (`-REV`), interim relief
 * (`(R)`), intervention (`(I)`). It reviews no ruling of its own.
 */
const ANCILLARY_FORM = new RegExp(
  String.raw`\s*(?:P|RX(?:${DASH}II)?)?\s*(?:${DASH}\s*(?:DEP|REC|INT|REV)\b|\(\s*[RI]\s*\))`,
  "u",
);

/**
 * A title that is nothing but a designation: at most one word (`Case`, in any
 * language), one docket and its form.
 */
const BARE_DESIGNATION = new RegExp(
  String.raw`^\s*(?:[\p{L}.]+\s+)?C\s*${DASH}\s*\d+\/\d{2}(?:${ANCILLARY_FORM.source}|${REVIEW_FORM.source})[\s.]*$`,
  "u",
);

/**
 * Where a notice prints the act's own designation: the case identifier, and
 * the last `#` part of a title record. The parts before it name the parties
 * and the subject, which may cite the same docket in another form. A title
 * without parts marks no end of its subject, so it is read only where it is
 * a designation and nothing else.
 */
const ownDesignations = ({
  caseIdentifier,
  noticeTitle,
}: Pick<Notice, "caseIdentifier" | "noticeTitle">) => [
  ...caseIdentifier,
  ...noticeTitle.flatMap((title) => {
    const parts = title.split("#").filter((part) => part.trim() !== "");
    const last = parts.at(-1);
    return last !== undefined &&
      (parts.length > 1 || BARE_DESIGNATION.test(last))
      ? [last]
      : [];
  }),
];

/**
 * The one ruling a review's notice title names, or undefined when the title
 * names none or several. It is identified by the ECLI printed with its
 * docket, else by the docket: an ECLI elsewhere in the title may be another
 * ruling's.
 */
const titleTarget = (title: readonly string[]) => {
  const text = title.join("\n");
  const dockets = new Set(
    [...text.matchAll(GENERAL_COURT_DOCKET)].flatMap(({ groups }) => {
      const number = groups?.["number"];
      const year = groups?.["year"];
      return number === undefined || year === undefined
        ? []
        : [`T-${number}/${year}`];
    }),
  );
  const eclis = new Set(
    Array.from(text.matchAll(GENERAL_COURT_ECLI), ([ecli]) =>
      ecli.replace(/^ECLI:/u, ""),
    ),
  );
  const [docket] = dockets;
  if (dockets.size !== 1 || docket === undefined || eclis.size > 1) {
    return undefined;
  }
  const paired = GENERAL_COURT_DOCKET_WITH_ECLI.exec(text)?.groups?.["ecli"];
  return {
    docket,
    target: {
      key:
        paired === undefined
          ? storedDocketKeyOf(docket)
          : `ECLI:${paired.replace(/^ECLI:/u, "")}`,
      relations: new Set<Relation>(),
      ambiguous: false,
    },
  };
};

/**
 * The General Court rulings this Court of Justice act reviews, with the
 * outcome its notice states. `null` is unread: the notice is missing,
 * damaged or of another work.
 *
 * A ruling is linked only from a structured relation, or, for a review by
 * its procedure (`REEX`) or docket (`RX`) without one, from the single
 * docket its notice title names, with an unknown outcome.
 */
export const planEuReviews = ({
  metadata,
}: {
  metadata: Record<string, unknown>;
}) => {
  const parsed = v.safeParse(notice, metadata);
  if (!parsed.success) {
    return null;
  }
  const { celex, reviewRelations, procedureType, noticeTitle, caseIdentifier } =
    parsed.output;
  // Only a notice of this very work may state that it has no relations; a
  // damaged, empty or foreign notice reads like a missing one.
  if (!isNoticeOfWork(reviewRelations.work, celex)) {
    return null;
  }
  if (!/^6\d{4}C[JO]\d{4}(?:\(\d+\))?$/u.test(celex)) {
    return [];
  }
  const own = celexToCaseNumber(celex);
  const labels = ownDesignations({ caseIdentifier, noticeTitle });
  if (labels.some((text) => marksOwnDocket(text, own, ANCILLARY_FORM))) {
    return [];
  }
  const codes = procedureType.map(({ code }) => code);
  const targets = relationTargets(reviewRelations);
  if (targets.size === 0) {
    const reviewByForm =
      codes.some((code) => /^REEX(?:=.*)?$/u.test(code)) ||
      labels.some((text) => marksOwnDocket(text, own, REVIEW_FORM));
    const named = reviewByForm ? titleTarget(noticeTitle) : undefined;
    if (named === undefined) {
      return [];
    }
    targets.set(named.docket, named.target);
  }
  return Array.from(targets, ([reviewedCaseNumber, target]) => {
    const { outcome, evidenceStatus } = target.ambiguous
      ? ({ outcome: "unknown", evidenceStatus: "metadata_only" } as const)
      : noticeOutcome({ relations: target.relations, codes });
    return {
      reviewedCaseNumber,
      reviewedCourt: "General Court",
      reviewedCitationKey: target.key,
      reviewedDocketFamilyKey:
        docketFamilyKeyOf(reviewedCaseNumber, "EU") ??
        panic("Invalid General Court docket"),
      reviewedDecisionDate: null,
      reviewedSheetNumber: null,
      outcome,
      source: "metadata" as const,
      evidenceStatus,
      openingEvidence: [],
      parserVersion: REVIEW_EXTRACTION_VERSIONS.EU,
    };
  });
};
