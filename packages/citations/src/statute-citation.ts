import { panic } from "better-result";

import type { Temporal } from "@stll/time";

import { createGaps, statuteDetails } from "./citation-details";
import type { Details, Gaps } from "./citation-details";
import { draftOf, repetitionOf } from "./citation-draft";
import type { CitationDraft } from "./citation-draft";
import type {
  CitableStatute,
  NotePosition,
  OfficialJournalReference,
  ProvisionPinpoint,
  StatuteKind,
} from "./citation-source";
import type { CitationStyleId } from "./citation-style";
import { italic, joinPresent } from "./citation-text";
import type { CitationPart } from "./citation-text";
import { czechDate, englishDate } from "./decision-citation";
import {
  formatGazetteAct,
  formatNationalStatute,
  gazetteCountryOf,
} from "./national-statute";
import type { GazetteCountry } from "./national-statute";

/** An act cited without a day is cited as such, and says no more than that. */
const UNDATED = "an act may be cited without a day";

type StatuteCitation = {
  gaps: Gaps;
  note: NotePosition;
  pinpoint: ProvisionPinpoint | null;
  source: Details<CitableStatute>;
  style: CitationStyleId;
};

const KIND_NAMES = {
  CZ: {
    act: "zákon",
    "constitutional-act": "ústavní zákon",
    decree: "vyhláška",
    "government-regulation": "nařízení vlády",
  },
  SK: {
    act: "zákon",
    "constitutional-act": "ústavný zákon",
    decree: "vyhláška",
    "government-regulation": "nariadenie vlády",
  },
} as const satisfies Record<GazetteCountry, Record<StatuteKind, string>>;

/** "§ 2913 odst. 1 zákona č. 89/2012 Sb., občanský zákoník". */
const gazetteStatute = (
  { gaps, note, pinpoint, source }: StatuteCitation,
  country: GazetteCountry,
): string => {
  const kind = gaps.require(source.kind, "act-kind");
  const number = gaps.require(source.number, "act-number");
  return formatGazetteAct(
    {
      asOf: gaps.allow(source.asOf, UNDATED),
      kind: kind === null ? null : KIND_NAMES[country][kind],
      // The number identifies the act; its name is said once, in the first note.
      name: note.type === "first" || number === null ? source.title : null,
      number,
      provision: pinpoint?.label ?? null,
    },
    country,
  );
};

/** OSCOLA 2.4: short title and year, then the part after a comma. */
const britishStatute = ({
  gaps,
  pinpoint,
  source,
}: StatuteCitation): string => {
  const cited = joinPresent([source.title, pinpoint?.label ?? null], ", ");
  const day = gaps.allow(source.asOf, UNDATED);
  return day === null ? cited : `${cited} (as at ${englishDate(day)})`;
};

const YEARLY_CODE_RE = /C\.?F\.?R\.?$/u;
/** R16.1.2: the current text goes without a year. */
const FEDERAL_CODE_RE = /U\.?S\.?C\.?$/u;
const CONSTITUTION_RE = /Const\.?$/u;
/** R16.1.4: unofficial codes, each cited with its publisher. */
const ANNOTATED_CODES = [
  { code: /U\.?S\.?C\.?A\.?$/u, publisher: "West" },
  { code: /U\.?S\.?C\.?S\.?$/u, publisher: "LexisNexis" },
] as const;

/** Indigo Book R16.1 and R19.1: "17 U.S.C. § 107". */
const americanStatute = ({
  gaps,
  note,
  pinpoint,
  source,
  style,
}: StatuteCitation): string => {
  const number = gaps.require(source.number, "act-number");
  // OSCOLA 2.6.2: foreign legislation without full stops.
  const code =
    style === "oscola" ? (number?.replaceAll(".", "") ?? null) : number;
  const cited = joinPresent(
    [code ?? source.title, pinpoint?.label ?? null],
    " ",
  );
  if (code !== null && CONSTITUTION_RE.test(code)) {
    if (gaps.allow(source.asOf, "R23.1: current text has no date") !== null) {
      gaps.miss("code-year");
    }
    return cited;
  }
  const named =
    code === null || note.type !== "first"
      ? cited
      : joinPresent([source.title, cited], ", ");
  const annotated = ANNOTATED_CODES.find((known) =>
    known.code.test(code ?? ""),
  );
  if (annotated !== undefined) {
    const day = gaps.allow(
      source.asOf,
      "R16.1.5: the current code has no year",
    );
    const edition = joinPresent(
      [annotated.publisher, day === null ? null : String(day.year)],
      " ",
    );
    return `${named} (${edition})`;
  }
  const isState =
    code !== null && !YEARLY_CODE_RE.test(code) && !FEDERAL_CODE_RE.test(code);
  if (isState) {
    // R17.2.1: a state code names its publisher unless it is official.
    gaps.miss("code-publisher");
  }
  if (isState || (code !== null && YEARLY_CODE_RE.test(code))) {
    const year = gaps.require(source.asOf, "code-year")?.year;
    return year === undefined ? named : `${named} (${String(year)})`;
  }
  const day = gaps.allow(source.asOf, "R16.1.2: the current code has no year");
  if (day !== null) {
    // R16.1.3 dates a past text by the code's edition, which no day gives.
    gaps.miss("code-year");
  }
  return named;
};

const ARTICLE_RE = /^Article(?<several>s?) /u;

/** OSCOLA 4.4.1: "art 5(1)", "arts 5 and 6". */
const oscolaArticle = (label: string): string =>
  label.replace(ARTICLE_RE, "art$<several> ");

const journalDay = (day: Temporal.PlainDate): string =>
  `${String(day.day)}.${String(day.month)}.${String(day.year)}`;

/** OSCOLA 4.4.1: "[2016] OJ L119/1", and by the day where no page exists. */
const datedJournal = (gazette: OfficialJournalReference): string => {
  const { place, publishedOn, series } = gazette;
  const at =
    place.type === "page"
      ? `${series}${place.issue}/${place.page}`
      : `${series} ${journalDay(publishedOn)}`;
  return `[${String(publishedOn.year)}] OJ ${at}`;
};

/** EU Interinstitutional Style Guide 3.1: "OJ L 119, 4.5.2016, p. 1". */
const numberedJournal = (gazette: OfficialJournalReference): string => {
  const { place, publishedOn, series } = gazette;
  const day = journalDay(publishedOn);
  return place.type === "page"
    ? `OJ ${series} ${place.issue}, ${day}, p. ${place.page}`
    : `OJ ${series}, ${place.number}, ${day}`;
};

const euAct = ({
  gaps,
  note,
  pinpoint,
  source,
  style,
}: StatuteCitation): string => {
  const label = pinpoint?.label ?? null;
  const requiredJournal = () => {
    const gazette = gaps.require(source.gazette, "gazette");
    return gazette === null ? null : datedJournal(gazette);
  };
  switch (style) {
    case "oscola":
      // OSCOLA 4.4.1: title, Official Journal, then the article.
      return joinPresent(
        [
          joinPresent([source.title, requiredJournal()], " "),
          label === null ? null : oscolaArticle(label),
        ],
        ", ",
      );
    case "us-indigo":
      return joinPresent([source.title, label, requiredJournal()], ", ");
    case "eu": {
      const act = label === null ? source.title : `${label} of ${source.title}`;
      // 3.2.1 and 3.2.2: the first footnote adds the Official Journal, later
      // references do not; 5.9.1 lets other publications cite more loosely.
      const gazette =
        note.type === "first"
          ? gaps.allow(source.gazette, "5.9.1: acts may be cited more loosely")
          : null;
      const cited =
        gazette === null ? act : `${act} (${numberedJournal(gazette)})`;
      const day = gaps.allow(source.asOf, UNDATED);
      return day === null ? cited : `${cited} (version of ${englishDate(day)})`;
    }
    case "cz": {
      const cited = joinPresent([label, source.title], " ");
      const day = gaps.allow(source.asOf, UNDATED);
      return day === null
        ? cited
        : `${cited}, ve znění účinném k ${czechDate(day)}`;
    }
    default:
      style satisfies never;
      return panic("Unhandled citation style");
  }
};

/** An act is cited as its own country cites it, whatever the style. */
const statuteOf = (citation: StatuteCitation): string => {
  const { gaps, pinpoint, source } = citation;
  const gazetteCountry = gazetteCountryOf(source.country);
  if (gazetteCountry !== null) {
    return gazetteStatute(citation, gazetteCountry);
  }
  switch (source.country.toUpperCase()) {
    case "GB":
    case "GBR":
      return britishStatute(citation);
    case "US":
    case "USA":
      return americanStatute(citation);
    case "EU":
      return euAct(citation);
    default:
      return formatNationalStatute({
        country: source.country,
        documentType: null,
        eli: source.eli,
        provision: pinpoint?.label ?? null,
        title: source.title,
        versionValidFrom: gaps.allow(source.asOf, UNDATED)?.toString() ?? null,
      });
  }
};

const repeatedStatute = ({
  gaps,
  note,
  pinpoint,
  source,
  style,
}: StatuteCitation): CitationPart[] | null => {
  const repetition = repetitionOf(note, pinpoint);
  if (repetition === "none") {
    return null;
  }
  const place =
    repetition === "same-place" || pinpoint === null ? null : pinpoint.label;
  switch (style) {
    case "cz":
      return [joinPresent(["Tamtéž", place], ", ")];
    case "us-indigo":
      // R23.4: a constitution is cited in full unless the provision repeats.
      return place !== null &&
        CONSTITUTION_RE.test(
          gaps.allow(source.number, "an act may go by its title") ?? "",
        )
        ? null
        : [italic("Id."), place === null ? null : ` ${place}`];
    // Neither guide abbreviates a repeated act.
    case "eu":
    case "oscola":
      return null;
    default:
      style satisfies never;
      return panic("Unhandled citation style");
  }
};

export const statuteDraft = ({
  source,
  ...details
}: Omit<StatuteCitation, "gaps" | "source"> & {
  source: CitableStatute;
}): CitationDraft => {
  const gaps = createGaps();
  const citation = { ...details, gaps, source: statuteDetails(source) };
  const parts = repeatedStatute(citation) ?? [statuteOf(citation)];
  return draftOf(parts, gaps);
};
