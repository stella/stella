import { panic } from "better-result";

import { createGaps, repetitionOf } from "./citation-draft";
import type { CitationDraft, Gaps } from "./citation-draft";
import type {
  NotePosition,
  ProvisionPinpoint,
  StatuteKind,
  StatuteSource,
} from "./citation-source";
import type { CitationStyleId } from "./citation-style";
import { italic, joined } from "./citation-text";
import type { CitationPart } from "./citation-text";
import { czechDate, englishDate } from "./decision-citation";
import { formatNationalStatute } from "./national-statute";

type StatuteCitation = {
  gaps: Gaps;
  note: NotePosition;
  pinpoint: ProvisionPinpoint | null;
  source: StatuteSource;
  style: CitationStyleId;
};

const CZECH_KINDS_GENITIVE = {
  act: "zákona",
  "constitutional-act": "ústavního zákona",
  decree: "vyhlášky",
  "government-regulation": "nařízení vlády",
} as const satisfies Record<StatuteKind, string>;

const CZECH_KINDS = {
  act: "zákon",
  "constitutional-act": "ústavní zákon",
  decree: "vyhláška",
  "government-regulation": "nařízení vlády",
} as const satisfies Record<StatuteKind, string>;

/** "§ 2913 odst. 1 zákona č. 89/2012 Sb., občanský zákoník". */
const czechStatute = ({
  gaps,
  note,
  pinpoint,
  source,
}: StatuteCitation): string => {
  const kind = gaps.need(source.kind, "act-kind");
  const number = gaps.need(source.number, "act-number");
  const kinds = pinpoint === null ? CZECH_KINDS : CZECH_KINDS_GENITIVE;
  const act = joined(
    [
      pinpoint?.label ?? null,
      kind === null ? null : kinds[kind],
      number === null ? null : `č. ${number}`,
    ],
    " ",
  );
  // The number identifies the act; its name is said once, in the first note.
  const title = note.type === "first" || number === null ? source.title : null;
  const asOf =
    source.asOf === null
      ? null
      : `ve znění účinném ke dni ${czechDate(source.asOf)}`;
  return joined([act, title, asOf], ", ");
};

/** OSCOLA 2.4: short title and year, then the part after a comma. */
const britishStatute = ({ pinpoint, source }: StatuteCitation): string => {
  const cited = joined([source.title, pinpoint?.label ?? null], ", ");
  return source.asOf === null
    ? cited
    : `${cited} (as at ${englishDate(source.asOf)})`;
};

const YEARLY_CODE_RE = /C\.?F\.?R\.?$/u;
/** R16.1.2, R23.1: the current text of these goes without a year. */
const UNDATED_CODE_RE = /(?:U\.?S\.?C\.?|Const\.?)$/u;

/** Indigo Book R16.1 and R19.1: "17 U.S.C. § 107". */
const americanStatute = ({
  gaps,
  note,
  pinpoint,
  source,
  style,
}: StatuteCitation): string => {
  const number = gaps.need(source.number, "act-number");
  // OSCOLA 2.6.2: foreign legislation without full stops.
  const code =
    style === "oscola" ? (number?.replaceAll(".", "") ?? null) : number;
  const cited = joined([code ?? source.title, pinpoint?.label ?? null], " ");
  const named =
    code === null || note.type !== "first"
      ? cited
      : joined([source.title, cited], ", ");
  const isState =
    code !== null && !YEARLY_CODE_RE.test(code) && !UNDATED_CODE_RE.test(code);
  if (isState) {
    // R17.2.1: a state code names its publisher unless it is official.
    gaps.need(null, "code-publisher");
  }
  if (isState || (code !== null && YEARLY_CODE_RE.test(code))) {
    const year = gaps.need(source.asOf, "code-year")?.year;
    return year === undefined ? named : `${named} (${String(year)})`;
  }
  if (source.asOf !== null) {
    // R16.1.3 dates a past text by the code's edition, which no day gives.
    gaps.need(null, "code-year");
  }
  return named;
};

const ARTICLE_RE = /^Article(?<several>s?) /u;

/** OSCOLA 4.4.1: "art 5(1)", "arts 5 and 6". */
const oscolaArticle = (label: string): string =>
  label.replace(ARTICLE_RE, "art$<several> ");

const euAct = ({ gaps, pinpoint, source, style }: StatuteCitation): string => {
  const label = pinpoint?.label ?? null;
  switch (style) {
    case "oscola":
      // OSCOLA 4.4.1: title, Official Journal, then the article.
      return joined(
        [
          joined([source.title, gaps.need(source.gazette, "gazette")], " "),
          label === null ? null : oscolaArticle(label),
        ],
        ", ",
      );
    case "us-indigo":
      return joined([source.title, label, source.gazette], ", ");
    case "eu": {
      const cited =
        label === null ? source.title : `${label} of ${source.title}`;
      return source.asOf === null
        ? cited
        : `${cited} (version of ${englishDate(source.asOf)})`;
    }
    case "cz": {
      const cited = joined([label, source.title], " ");
      return source.asOf === null
        ? cited
        : `${cited}, ve znění účinném ke dni ${czechDate(source.asOf)}`;
    }
    default:
      style satisfies never;
      return panic("Unhandled citation style");
  }
};

/** An act is cited as its own country cites it, whatever the style. */
const statuteOf = (citation: StatuteCitation): string => {
  const { pinpoint, source } = citation;
  switch (source.country.toUpperCase()) {
    case "CZ":
    case "CZE":
      return czechStatute(citation);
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
        eli: source.eli,
        provision: pinpoint?.label ?? null,
        title: source.title,
        versionValidFrom: source.asOf?.toString() ?? null,
      });
  }
};

const repeatedStatute = ({
  note,
  pinpoint,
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
      return [joined(["Tamtéž", place], ", ")];
    case "us-indigo":
      return [italic("Id."), place === null ? null : ` ${place}`];
    // Neither guide abbreviates a repeated act.
    case "eu":
    case "oscola":
      return null;
    default:
      style satisfies never;
      return panic("Unhandled citation style");
  }
};

export const statuteDraft = (
  citation: Omit<StatuteCitation, "gaps">,
): CitationDraft => {
  const gaps = createGaps();
  const parts = repeatedStatute({ ...citation, gaps }) ?? [
    statuteOf({ ...citation, gaps }),
  ];
  return { missing: gaps.found(), parts };
};
