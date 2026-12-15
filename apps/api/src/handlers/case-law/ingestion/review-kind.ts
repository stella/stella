import { panic } from "better-result";
import * as v from "valibot";

import { EU_ECLI_COURT_REGISTRY } from "@stll/api-contract/case-law-courts";
import type { DecisionReviewKind } from "@stll/api-contract/case-law-reviews";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import { decisionCitationKeyOf } from "./citation-extractor";
import { celexToCaseNumber, unpaddedDocket } from "./eu-case-number";

/**
 * The one owner of what a review link is. A link's kind is never stored:
 * the planner and the reader both derive it here from the reviewing act's
 * own record, so a correction applies to every stored link at once.
 */

/**
 * The dashes a docket is printed with (hyphen-minus, non-breaking hyphen,
 * en dash, minus sign, hyphen), as the members of a character class. Every
 * docket pattern takes them from this one place.
 */
export const DASHES = String.raw`\-‑–−‐`;
export const DASH = `[${DASHES}]`;

/**
 * An EU docket's key, from the one owner every `citation_key` writer uses,
 * or null for a text that names no docket. A label that pads the case number
 * keys as the docket the CELEX number gives.
 */
const docketKeyOf = (docket: string) =>
  decisionCitationKeyOf({
    caseNumber: unpaddedDocket(docket),
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    country: "EU",
  });

/** The key a review row stores for a docket read from the Court's data. */
export const storedDocketKeyOf = (docket: string) =>
  docketKeyOf(docket) ?? panic("An EU docket read from a notice has no key");

/** Whether a label marks the act's own docket with the given form. */
export const marksOwnDocket = (text: string, own: string, form: RegExp) =>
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
 * The procedure codes of the Court's register that this owner knows, each
 * seen in the Court's notices:
 * - `RECT`: rectification of a ruling.
 * - `REVI`: revision of a ruling.
 * - `OMST`: an application to supplement a ruling, a remedy with no kind
 *   of its own here.
 * - `REEX`: review of a General Court ruling.
 * - `PVOI`: appeal.
 * - Codes naming the subject of the case, not a remedy: `ANNU` (annulment),
 *   `FONC` (civil service), `MANQ` (failure to fulfil obligations), `PREJ`
 *   (preliminary ruling), `RESP` (damages), `SANC` (penalties).
 */
const EU_PROCEDURE_CODES = [
  "ANNU",
  "FONC",
  "MANQ",
  "OMST",
  "PREJ",
  "PVOI",
  "RECT",
  "REEX",
  "RESP",
  "REVI",
  "SANC",
] as const;
type EuProcedureCode = (typeof EU_PROCEDURE_CODES)[number];

type CodeRole = "rectification" | "revision" | "remedy" | "review" | "subject";

const roleOf = (code: EuProcedureCode): CodeRole => {
  switch (code) {
    case "RECT":
      return "rectification";
    case "REVI":
      return "revision";
    case "OMST":
      return "remedy";
    case "REEX":
      return "review";
    case "PVOI":
    case "ANNU":
    case "FONC":
    case "MANQ":
    case "PREJ":
    case "RESP":
    case "SANC":
      return "subject";
    default:
      code satisfies never;
      return panic("Unhandled EU procedure code");
  }
};

const isEuProcedureCode = (family: string): family is EuProcedureCode =>
  EU_PROCEDURE_CODES.some((code) => code === family);

/** A code's family: `REVI=RI` is a revision found inadmissible. */
export const procedureFamilyOf = (code: string) =>
  code.split("=", 1)[0] ?? code;

/**
 * The roles the act's codes name, and the families no role is known for.
 * An unknown family never vanishes: callers count and log it.
 */
export const procedureRoles = (codes: readonly string[]) => {
  const roles = new Set<CodeRole>();
  const unknown = new Set<string>();
  for (const code of codes) {
    const family = procedureFamilyOf(code);
    if (isEuProcedureCode(family)) {
      roles.add(roleOf(family));
    } else {
      unknown.add(family);
    }
  }
  return { roles, unknown: [...unknown].toSorted() };
};

/** The reviewing act's own record, as every language version stores it. */
export const euReviewerFacts = v.object({
  celex: v.string(),
  procedureType: v.optional(v.array(v.object({ code: v.string() })), []),
  // The Office's whole title record ends with the act's case designation.
  noticeTitle: v.optional(v.array(v.string()), []),
  caseIdentifier: v.optional(v.array(v.string()), []),
});
export type EuReviewerFacts = v.InferOutput<typeof euReviewerFacts>;

/**
 * Whether a Court of Justice act reviews a General Court ruling by its
 * procedure (`REEX`) or its own docket's form (`RX`).
 */
export const isReviewByForm = ({
  celex,
  procedureType,
  noticeTitle,
  caseIdentifier,
}: EuReviewerFacts) =>
  procedureRoles(procedureType.map(({ code }) => code)).roles.has("review") ||
  [...caseIdentifier, ...noticeTitle].some((text) =>
    marksOwnDocket(text, celexToCaseNumber(celex), REVIEW_FORM),
  );

const COURT_OF_JUSTICE = EU_ECLI_COURT_REGISTRY.C.name;

/** Whether a kind settles the reviewed ruling's appeal status. */
export const settlesAppealStatus = (kind: DecisionReviewKind): boolean => {
  switch (kind) {
    case "appeal":
    case "review":
      return true;
    case "revision":
    case "rectification":
    case "unclassified":
      return false;
    default:
      kind satisfies never;
      return panic("Unhandled review kind");
  }
};

/**
 * The incoming links that set a ruling's appeal status. Remedies lie only
 * against a final ruling, against which no appeal lies, so one ruling with
 * both is a broken owner rule, never data to answer from.
 */
export const appealReviewLinks = <TLink extends { kind: DecisionReviewKind }>(
  incoming: readonly TLink[],
): readonly TLink[] => {
  const appeals = incoming.filter(({ kind }) => settlesAppealStatus(kind));
  if (appeals.length > 0 && appeals.length < incoming.length) {
    return panic("A ruling has both appeal and remedy links");
  }
  return appeals;
};

/**
 * The kind of a remedy a Court of Justice act brings against a ruling of
 * its own court: rectification over revision, else unclassified.
 */
export const remedyKindOf = (
  codes: readonly string[],
): Extract<
  DecisionReviewKind,
  "revision" | "rectification" | "unclassified"
> => {
  const { roles } = procedureRoles(codes);
  if (roles.has("rectification")) {
    return "rectification";
  }
  return roles.has("revision") ? "revision" : "unclassified";
};

/**
 * What a stored link is. Outside the EU every link is an appeal. A link to a
 * Court of Justice ruling is a remedy, since no appeal lies against that
 * court. A link to a General Court ruling rests on the Court's relation or
 * the act's review form, so it is a review or an appeal whatever else its
 * codes say. An EU record that no longer reads names no code and no form.
 */
export const reviewKindOf = ({
  country,
  reviewerMetadata,
  reviewedCourt,
}: {
  country: string;
  reviewerMetadata: unknown;
  reviewedCourt: string;
}): DecisionReviewKind => {
  if (country !== "EU") {
    return "appeal";
  }
  const parsed = v.safeParse(euReviewerFacts, reviewerMetadata);
  const facts = parsed.success ? parsed.output : null;
  if (reviewedCourt === COURT_OF_JUSTICE) {
    return remedyKindOf(
      facts === null ? [] : facts.procedureType.map(({ code }) => code),
    );
  }
  return facts !== null && isReviewByForm(facts) ? "review" : "appeal";
};
