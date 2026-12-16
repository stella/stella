import { panic } from "better-result";
import * as v from "valibot";

import type { RemedyUnlinkedReason } from "@stll/api-contract/case-law-reviews";

import { readCaseLawCelex } from "./eu-case-number";
import {
  isAncillaryByForm,
  isProcedureResult,
  procedureRoles,
} from "./review-kind";

/**
 * The ruling a remedy on a Court of Justice docket is against. The Court
 * records no relation from a rectification, a revision or a supplement to the
 * ruling it concerns, so the docket names it, and a docket holds more than
 * its ruling: orders on costs, interim relief, intervention, and earlier
 * remedies, the first of them with no number of its own. The ruling that
 * decided the case is told from them by its own procedure codes.
 */

/**
 * One stored version of an act numbered first on the docket (`62016CJ0180`,
 * `62016CO0180`, never `62016CO0180(01)`), with what the notice says of it.
 */
export const docketActSchema = v.object({
  id: v.string(),
  celex: v.string(),
  /** Held, and not published: listed only, or redacted. */
  withheld: v.boolean(),
  // Null where the version's notice was not read for them.
  procedureType: v.fallback(
    v.nullable(v.array(v.object({ code: v.string() }))),
    null,
  ),
  caseIdentifier: v.fallback(v.array(v.string()), []),
  noticeTitle: v.fallback(v.array(v.string()), []),
});
export type DocketAct = v.InferOutput<typeof docketActSchema>;

type DecidingRuling =
  | { type: "linked"; decisionId: string }
  | { type: "unlinked"; reason: RemedyUnlinkedReason };

type ActState =
  "absent" | "withheld" | "unidentified" | "ancillary" | "deciding";

/**
 * What one version's notice says the act is. A judgment decides its case
 * unless a code makes it a remedy. An order may be anything the Court orders,
 * so it decides only where a code records how the case ended, and the form its
 * docket is printed with is not that of an order beside the ruling. A code no
 * role is known for leaves either unidentified, and so does an order whose
 * notice states neither title nor case identifier: no form could be read.
 */
const noticeStateOf = (
  act: Omit<DocketAct, "id" | "withheld">,
  document: "J" | "O",
): "unidentified" | "ancillary" | "deciding" => {
  const { celex, procedureType, caseIdentifier, noticeTitle } = act;
  const own = readCaseLawCelex(celex);
  if (own.type === "refused" || procedureType === null) {
    return "unidentified";
  }
  const codes = procedureType.map(({ code }) => code);
  const { roles, unknown } = procedureRoles(codes);
  if (
    roles.has("rectification") ||
    roles.has("revision") ||
    roles.has("remedy")
  ) {
    return "ancillary";
  }
  if (codes.length === 0 || unknown.length > 0) {
    return "unidentified";
  }
  if (document === "J") {
    return "deciding";
  }
  if (isAncillaryByForm(act, own.docket)) {
    return "ancillary";
  }
  if (caseIdentifier.length === 0 && noticeTitle.length === 0) {
    return "unidentified";
  }
  return codes.some((code) => isProcedureResult(code.split("=")[1] ?? ""))
    ? "deciding"
    : "unidentified";
};

const publicActSchema = v.omit(docketActSchema, ["id", "withheld"]);

/**
 * Whether a published act may be the ruling that decided its case, by its own
 * record: a first-numbered judgment or order of the Court of Justice that no
 * code or form shows to be beside the ruling. A remedy on its docket that is
 * linked to no ruling may then be against it.
 */
export const mayBeDecidingRuling = (metadata: unknown): boolean => {
  const act = v.safeParse(publicActSchema, metadata);
  if (!act.success) {
    return false;
  }
  const read = readCaseLawCelex(act.output.celex);
  return (
    read.type === "read" &&
    read.court === "C" &&
    read.isFirstAct &&
    (read.document === "J" || read.document === "O") &&
    noticeStateOf(act.output, read.document) !== "ancillary"
  );
};

/** The versions of one act as one state: its published, read notices agree. */
const actStateOf = (
  versions: readonly DocketAct[],
  document: "J" | "O",
): ActState => {
  if (versions.length === 0) {
    return "absent";
  }
  const published = versions.filter(({ withheld }) => !withheld);
  if (published.length === 0) {
    return "withheld";
  }
  const states = new Set(
    published
      .filter(({ procedureType }) => procedureType !== null)
      .map((version) => noticeStateOf(version, document)),
  );
  const [state] = states;
  return states.size === 1 && state !== undefined ? state : "unidentified";
};

const unlinked = (reason: RemedyUnlinkedReason): DecidingRuling => ({
  type: "unlinked",
  reason,
});

export const decidingRulingOf = (
  acts: readonly DocketAct[],
): DecidingRuling => {
  const versionsOf = (document: "J" | "O") =>
    acts.filter(({ celex }) => {
      const read = readCaseLawCelex(celex);
      return read.type === "read" && read.document === document;
    });
  const linked = (versions: readonly DocketAct[]): DecidingRuling => ({
    type: "linked",
    // Any version names the work; the smallest id is the same on every run.
    decisionId:
      versions
        .filter(({ withheld }) => !withheld)
        .map(({ id }) => id)
        .toSorted()
        .at(0) ?? panic("A deciding ruling has no published version"),
  });
  const judgments = versionsOf("J");
  const orders = versionsOf("O");
  const order = actStateOf(orders, "O");
  const judgment = actStateOf(judgments, "J");
  switch (judgment) {
    case "deciding":
      return order === "deciding"
        ? unlinked("several_deciding_rulings")
        : linked(judgments);
    case "withheld":
      return unlinked("deciding_ruling_withheld");
    case "unidentified":
      return unlinked("deciding_ruling_unidentified");
    case "absent":
    case "ancillary":
      break;
    default:
      judgment satisfies never;
      return panic("Unhandled judgment state");
  }
  switch (order) {
    case "deciding":
      return linked(orders);
    case "withheld":
      return unlinked("deciding_ruling_withheld");
    case "unidentified":
      return unlinked("deciding_ruling_unidentified");
    case "absent":
    case "ancillary":
      return unlinked("deciding_ruling_absent");
    default:
      order satisfies never;
      return panic("Unhandled order state");
  }
};
