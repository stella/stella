import type { DecisionBodySource } from "@stll/api-contract/case-law-body-source";
import type { CourtTierLabel } from "@stll/api-contract/case-law-court-tiers";
import type { PublisherSummaryRole } from "@stll/legal-ast/document-ast";
import { SUPPLEMENT_PIECE_IDS } from "@stll/legal-ast/reader-text-fields";

import type { TopMatterSource } from "./reader-text-pieces.logic";

/**
 * What the rule reads of a decision. Named here rather than taken from the
 * reader's own type, which reaches its components: the API checks this rule
 * too, without a browser's types.
 */
type HeadnoteDecision = {
  bodySource?: DecisionBodySource;
  court: string;
  courtAbbreviation: string | null;
  courtTier: CourtTierLabel;
  source?: { adapterKey: string };
  sourceAttributionUrl: string | null;
};

/** The court's own chip, where the registry abbreviates it. */
type CourtChip = { abbreviation: string; tier: CourtTierLabel };

/**
 * What the court says its text is beside the decision, where it says so. Text
 * a court wrote is not thereby part of what it decided.
 */
type CourtTextStanding = "not-part-of-decision" | "not-stated";

/**
 * Who wrote a block of top matter, named only where that is established.
 *
 * `not-stated` is what a headnote is unless its source says otherwise: the
 * same section holds sentences a court wrote, a registry's or a reporter's
 * syllabus, and an editor's abstract, and a wrong author is a false statement
 * about a legal source.
 */
export type HeadnoteOrigin =
  | { type: "ai" }
  | {
      type: "court";
      chip: CourtChip | null;
      court: string;
      standing: CourtTextStanding;
    }
  /** `source`: the host the text was published at, where the read names it. */
  | { type: "not-stated"; source: string | null };

type TopMatterField = keyof typeof SUPPLEMENT_PIECE_IDS;

type CourtWritten = {
  /** The courts the source writes for; it may print others' decisions too. */
  courts: RegExp;
  fields: readonly TopMatterField[];
  roles: readonly PublisherSummaryRole[];
  standing: CourtTextStanding;
};

/**
 * The sources that establish that the deciding court wrote the text, and for
 * which of their texts. Everything else is `not-stated`: a source goes in
 * here with its evidence, never by default.
 */
export const COURT_WRITTEN_TOP_MATTER: ReadonlyMap<string, CourtWritten> =
  new Map([
    // The Czech Supreme Court's database: the headnote (`Právní věta`) and the
    // annotation (`Anotace`) are its own. It also carries selected decisions
    // of lower courts, which did not write them.
    [
      "cz-ns",
      {
        courts: /^Nejvyšší soud$/u,
        fields: ["legalSentence", "abstract"],
        roles: [],
        standing: "not-stated",
      },
    ],
    // The Czech Constitutional Court's database states it on the abstract page
    // itself (stored: `cz-us-abstract-i-us-549-2000.html.gz` in the ingestion
    // adapters' fixtures): its analytical department writes the abstracts, the
    // judge rapporteur or their office the legal sentences, and neither is
    // part of the decision; both are for information only.
    [
      "cz-us",
      {
        courts: /^Ústavní soud$/u,
        fields: ["legalSentence", "abstract"],
        roles: [],
        standing: "not-part-of-decision",
      },
    ],
    // The Polish administrative courts' database: the thesis (`Tezy`) is the
    // court's own statement of the point of law, printed above the decision.
    [
      "pl-nsa",
      {
        courts: /^(?:Naczelny|Wojewódzki) Sąd Administracyjny/u,
        fields: [],
        roles: ["headnotes"],
        standing: "not-stated",
      },
    ],
  ]);

/** What the source establishes about this text, or `null` where nothing. */
const courtWritten = (
  source: TopMatterSource,
  {
    bodySource,
    court,
    source: publisher,
  }: Pick<HeadnoteDecision, "bodySource" | "court" | "source">,
): CourtWritten | null => {
  const written =
    publisher === undefined
      ? undefined
      : COURT_WRITTEN_TOP_MATTER.get(publisher.adapterKey);
  if (written === undefined || !written.courts.test(court)) {
    return null;
  }
  if (source.type === "text") {
    return written.fields.some(
      (field) => SUPPLEMENT_PIECE_IDS[field] === source.pieceId,
    )
      ? written
      : null;
  }
  // Blocks may come from a collection that printed the decision, which the
  // decision's own source says nothing about.
  return bodySource?.textSource === "host" &&
    source.blocks.every(({ role }) =>
      written.roles.some((established) => established === role),
    )
    ? written
    : null;
};

/**
 * The court as the writer of a text about its decision: its chip where the
 * read abbreviated it, and its name in words everywhere else.
 *
 * No chip is invented for a court the registry did not answer for: the read
 * then states no abbreviation and a placeholder tier (`courtPresentation`).
 */
export const courtHeadnoteOrigin = (
  {
    courtAbbreviation,
    courtTier,
    court,
  }: Pick<HeadnoteDecision, "court" | "courtAbbreviation" | "courtTier">,
  standing: CourtTextStanding,
): Extract<HeadnoteOrigin, { type: "court" }> => ({
  type: "court",
  chip:
    courtAbbreviation !== null && courtAbbreviation !== ""
      ? { abbreviation: courtAbbreviation, tier: courtTier }
      : null,
  court,
  standing,
});

const publishedAt = ({
  bodySource,
  sourceAttributionUrl: url,
}: Pick<HeadnoteDecision, "bodySource" | "sourceAttributionUrl">):
  string | null =>
  bodySource?.textSource === "collection" || url === null || !URL.canParse(url)
    ? null
    : new URL(url).host.replace(/^www\./u, "") || null;

/** Who wrote a section the decision opens with. */
export const topMatterOrigin = (
  source: TopMatterSource,
  decision: HeadnoteDecision,
): HeadnoteOrigin => {
  const written = courtWritten(source, decision);
  return written === null
    ? { type: "not-stated", source: publishedAt(decision) }
    : courtHeadnoteOrigin(decision, written.standing);
};
