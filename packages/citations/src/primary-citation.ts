import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import { parsePlainDate } from "@stll/time";

import type { CitableStatute, Cited } from "./citation-source";
import type { ActiveCitationStyle, CitationStyleName } from "./citation-style";
import { NATIONAL_CITATION_STYLE } from "./citation-style";
import type { CitationRun } from "./citation-text";
import { formatCitation } from "./format-citation";
import { formatNationalDecision } from "./national-decision";
import type { DecisionCitationInput } from "./national-decision";
import { formatNationalStatute, gazetteCountryOf } from "./national-statute";

/** A decision or an act as its reader holds it, with the place quoted. */
export type PrimarySource =
  | ({ type: "decision" } & DecisionCitationInput)
  | ({
      type: "statute";
      /** The publisher's kind of act, in its own language. */
      documentType: string | null;
      /** The provision a quotation sits in; null outside any provision. */
      provision: string | null;
      /** The day the consolidation quoted came into force, ISO 8601. */
      versionValidFrom: string | null;
    } & Pick<CitableStatute, "country" | "eli" | "title">);

/** A citation in one face throughout, or in runs that set names in italics. */
export type PrimaryCitation = string | readonly CitationRun[];

const nationalText = (source: PrimarySource): string | null =>
  source.type === "decision"
    ? formatNationalDecision(source)
    : formatNationalStatute(source);

const decisionPinpoint = ({
  paragraph,
  pincite,
}: DecisionCitationInput): Extract<Cited, { type: "decision" }>["pinpoint"] => {
  if (paragraph !== null) {
    return {
      type: "paragraph",
      range: { first: String(paragraph.first), last: String(paragraph.last) },
    };
  }
  return pincite === null
    ? null
    : { type: "page", range: { first: pincite, last: pincite } };
};

const citedOf = (source: PrimarySource): Cited => {
  if (source.type === "decision") {
    return {
      type: "decision",
      // The reader holds neither; a style that prints the bench has a gap.
      source: { ...source, formation: null, shortName: null },
      pinpoint: decisionPinpoint(source),
    };
  }
  const { country, eli, provision, title, versionValidFrom } = source;
  return {
    type: "statute",
    source: {
      asOf: versionValidFrom === null ? null : parsePlainDate(versionValidFrom),
      country,
      eli,
      title,
      // The corpus states none of these apart from the title.
      gazette: null,
      kind: null,
      number: null,
    },
    pinpoint:
      provision === null ? null : { type: "provision", label: provision },
  };
};

/** The text of `source` in `style` itself; null where the style lacks one. */
const styledText = (
  source: PrimarySource,
  national: string,
  style: ReleasedCitationStyleId,
): PrimaryCitation | null => {
  const country = source.country.toUpperCase();
  if (gazetteCountryOf(country) !== null) {
    if (source.type === "statute") {
      // An act goes by its own country's form, whatever the style.
      return null;
    }
    if (style === "cz") {
      // The national form of these courts is the Czech one.
      return national;
    }
  } else if (style === "cz") {
    return null;
  }
  if (source.type === "statute" && country === "EU") {
    // The words around an act of the Union are those of its text's language,
    // which the reader does not state.
    return null;
  }
  const result = formatCitation({
    ...citedOf(source),
    form: { type: "footnote", note: { type: "first" } },
    style,
  });
  // A detail the source does not state is never made up.
  if (result.type !== "complete") {
    return null;
  }
  // An act of a country without a form of its own reads the same in any style.
  return source.type === "statute" && result.citation.plain === national
    ? null
    : result.citation.runs;
};

/**
 * One decision or act, cited in `style`, or in the national form of its own
 * country where the source lacks what the style requires; null for a decision
 * that has no citable number.
 */
export const citePrimarySource = (
  source: PrimarySource,
  style: CitationStyleName,
): PrimaryCitation | null => {
  const national = nationalText(source);
  return national === null || style === NATIONAL_CITATION_STYLE
    ? national
    : (styledText(source, national, style) ?? national);
};

const runsOf = (citation: PrimaryCitation | null): readonly CitationRun[] =>
  typeof citation === "string"
    ? [{ style: "plain", text: citation }]
    : (citation ?? []);

/**
 * The style in use and the others, where picking one changes the citation of
 * this source; null where all of them write the same, so that no style is
 * named beside a citation it has no part in.
 */
export const citationStyleChoice = (
  source: PrimarySource,
  active: ActiveCitationStyle<CitationStyleName>,
): ActiveCitationStyle<CitationStyleName> | null => {
  const written = new Set(
    active.choices.map((style) =>
      JSON.stringify(
        runsOf(citePrimarySource(source, style)).map((run) => [
          run.style,
          run.text,
        ]),
      ),
    ),
  );
  return written.size > 1 ? active : null;
};
