import { panic } from "better-result";
import * as v from "valibot";

import { EU_ECLI_COURT_REGISTRY } from "@stll/api-contract/case-law-courts";
import type { DecisionReviewKind } from "@stll/api-contract/case-law-reviews";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import { decisionCitationKeyOf } from "./citation-extractor";
import {
  celexToCaseNumber,
  DASH,
  DASHES,
  readEuDocket,
} from "./eu-case-number";

/**
 * The one owner of what a review link is. A link's kind is never stored:
 * the planner and the reader both derive it here from the reviewing act's
 * own record, so a correction applies to every stored link at once.
 */

/**
 * An EU docket's key, from the one owner every `citation_key` writer uses,
 * or null for a text that names no docket. However a label spells it, it
 * keys as the docket the CELEX number gives.
 */
const docketKeyOf = (text: string) => {
  const read = readEuDocket(text);
  return read.type === "refused"
    ? null
    : decisionCitationKeyOf({
        caseNumber: read.docket,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        country: "EU",
      });
};

/** The key a review row stores for a docket read from the Court's data. */
export const storedDocketKeyOf = (docket: string) =>
  docketKeyOf(docket) ?? panic("An EU docket read from a notice has no key");

/**
 * Whether a label marks the act's own docket with the given form. A docket
 * without its court's letter is read too, never the number of another court's
 * docket: `T-214/85` is not `214/85`.
 */
export const marksOwnDocket = (text: string, own: string, form: RegExp) =>
  [
    ...text.matchAll(
      new RegExp(
        String.raw`(?:\bC\s*${DASH}\s*|(?<![\p{L}\d\/.]|${DASH}\s*))\d+\/(?:19|20)?\d{2}(?=${form.source})`,
        "giu",
      ),
    ),
  ].some((match) => {
    const key = docketKeyOf(match[0]);
    return key !== null && key === docketKeyOf(own);
  });

/**
 * Where a notice prints the act's own docket with its form: the case
 * identifier, and the last `#` part of a title record. A notice may state
 * either alone, so whoever reads a form reads both. The title's earlier parts
 * name the parties and the subject, which may cite the same docket in another
 * form. A title without parts marks no end of its subject, so it is read only
 * where it is a designation and nothing else: at most one word (`Case`, in
 * any language), one docket and its form.
 */
export type DocketLabels = {
  caseIdentifier: readonly string[];
  noticeTitle: readonly string[];
};
const marksOwnDocketIn = (
  { caseIdentifier, noticeTitle }: DocketLabels,
  own: string,
  form: RegExp,
) => {
  const bareDesignation = new RegExp(
    String.raw`^\s*(?:[\p{L}.]+\s+)?(?:C\s*${DASH}\s*)?\d+\/(?:19|20)?\d{2}(?:${form.source})[\s.]*$`,
    "iu",
  );
  const closing = noticeTitle.flatMap((title) => {
    const parts = title.split("#").filter((part) => part.trim() !== "");
    const last = parts.at(-1);
    return last !== undefined &&
      (parts.length > 1 || bareDesignation.test(last))
      ? [last]
      : [];
  });
  return [...caseIdentifier, ...closing].some((text) =>
    marksOwnDocket(text, own, form),
  );
};

/**
 * An act beside the ruling on its docket, by the form its own docket is
 * printed with: costs (`-DEP`), rectification (`-REC`), interpretation
 * (`-INT`), revision (`-REV`), third-party proceedings (` TO`), interim
 * relief (`(R)`), intervention (`(I)`). It reviews no ruling of another court
 * and decides no case. The form only ever excludes; it links nothing.
 */
const ANCILLARY_FORM = new RegExp(
  String.raw`\s*(?:P|RX(?:${DASH}II)?)?\s*(?:(?:${DASH}\s*|\s)(?:DEP|REC|INT|REV|TO)\b|\(\s*[RI]\s*\))`,
  "u",
);
export const isAncillaryByForm = (labels: DocketLabels, own: string) =>
  marksOwnDocketIn(labels, own, ANCILLARY_FORM);

/**
 * The own docket in any form. Alone it may end with the form of a case, never
 * of an act beside one: none, appeal (`P`), urgent (`PPU`), review (`RX`).
 */
const ANY_FORM = new RegExp(
  String.raw`(?!\d)(?:\s*(?:PPU|P|RX(?:${DASH}II)?))?`,
  "u",
);
/**
 * Whether the notice prints the act's own designation where its form is read.
 * Where it does not, the lack of an ancillary form says nothing of the act.
 */
export const statesOwnDesignation = (labels: DocketLabels, own: string) =>
  marksOwnDocketIn(labels, own, ANY_FORM);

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

/**
 * The procedure results the Court records on a code (`PVOI=…`): obtained,
 * dismissed as unfounded, dismissed as inadmissible, no need to adjudicate.
 * Any other result is unknown and settles nothing.
 */
const PROCEDURE_RESULTS = ["OB", "RF", "RI", "NL"] as const;
export type ProcedureResult = (typeof PROCEDURE_RESULTS)[number];
export const isProcedureResult = (value: string): value is ProcedureResult =>
  PROCEDURE_RESULTS.some((result) => result === value);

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
 * procedure (`REEX`) or its own docket's form (`RX`). It names the kind of a
 * link the Court's data already made, and makes none.
 */
const isReviewByForm = (facts: EuReviewerFacts) => {
  const codes = facts.procedureType.map(({ code }) => code);
  if (procedureRoles(codes).roles.has("review")) {
    return true;
  }
  const own = celexToCaseNumber(facts.celex);
  return (
    own.type === "docket" && marksOwnDocketIn(facts, own.docket, REVIEW_FORM)
  );
};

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
