import type { CourtTierLabel } from "@stll/api-contract/case-law-court-tiers";
import type { PublisherSummaryRole } from "@stll/legal-ast/document-ast";

import { SUPPLEMENT_PIECE_IDS } from "./reader-text-pieces.logic";
import type { TopMatterSource } from "./reader-text-pieces.logic";
import type { ReaderDecision } from "./reader-types";

/** The court's own chip, where the registry abbreviates it. */
type CourtChip = { abbreviation: string; tier: CourtTierLabel };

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
  | { type: "court"; chip: CourtChip | null; court: string }
  /** `source`: the host the text was published at, where the read names it. */
  | { type: "not-stated"; source: string | null };

type TopMatterField = keyof typeof SUPPLEMENT_PIECE_IDS;

type CourtWritten = {
  /** The courts the source writes for; it may print others' decisions too. */
  courts: RegExp;
  fields: readonly TopMatterField[];
  roles: readonly PublisherSummaryRole[];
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
      },
    ],
  ]);

const courtWrote = (
  source: TopMatterSource,
  {
    bodySource,
    court,
    source: publisher,
  }: Pick<ReaderDecision, "bodySource" | "court" | "source">,
): boolean => {
  const written =
    publisher === undefined
      ? undefined
      : COURT_WRITTEN_TOP_MATTER.get(publisher.adapterKey);
  if (written === undefined || !written.courts.test(court)) {
    return false;
  }
  if (source.type === "text") {
    return written.fields.some(
      (field) => SUPPLEMENT_PIECE_IDS[field] === source.pieceId,
    );
  }
  // Blocks may come from a collection that printed the decision, which the
  // decision's own source says nothing about.
  return (
    bodySource?.textSource === "host" &&
    source.blocks.every(({ role }) =>
      written.roles.some((established) => established === role),
    )
  );
};

/**
 * The court as the writer of a text about its decision: its chip where the
 * read abbreviated it, and its name in words everywhere else.
 *
 * No chip is invented for a court the registry did not answer for: the read
 * then states no abbreviation and a placeholder tier (`courtPresentation`).
 */
export const courtHeadnoteOrigin = ({
  courtAbbreviation,
  courtTier,
  court,
}: Pick<ReaderDecision, "court" | "courtAbbreviation" | "courtTier">): Extract<
  HeadnoteOrigin,
  { type: "court" }
> =>
  courtAbbreviation !== null && courtAbbreviation !== ""
    ? {
        type: "court",
        chip: { abbreviation: courtAbbreviation, tier: courtTier },
        court,
      }
    : { type: "court", chip: null, court };

const publishedAt = ({
  bodySource,
  sourceAttributionUrl: url,
}: Pick<ReaderDecision, "bodySource" | "sourceAttributionUrl">):
  string | null =>
  bodySource?.textSource === "collection" || url === null || !URL.canParse(url)
    ? null
    : new URL(url).host.replace(/^www\./u, "") || null;

/** Who wrote a section the decision opens with. */
export const topMatterOrigin = (
  source: TopMatterSource,
  decision: ReaderDecision,
): HeadnoteOrigin =>
  courtWrote(source, decision)
    ? courtHeadnoteOrigin(decision)
    : { type: "not-stated", source: publishedAt(decision) };
