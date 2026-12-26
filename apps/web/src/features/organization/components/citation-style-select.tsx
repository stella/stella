import { useTranslations } from "use-intl";

import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import type { BookSource } from "@stll/citations/citation-source";
import { NATIONAL_CITATION_STYLE } from "@stll/citations/citation-style";
import type {
  CitationStyleName,
  OrganizationStyleChoice,
} from "@stll/citations/citation-style";
import { formatCitation } from "@stll/citations/format-citation";
import { citePrimarySource } from "@stll/citations/primary-citation";
import type { PrimarySource } from "@stll/citations/primary-citation";
import { punctuateCitation } from "@stll/citations/quoted-copy";
import type { SelectionCitation } from "@stll/citations/quoted-copy";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { Temporal } from "@stll/time";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import { CITATION_STYLE_NAMES } from "@/lib/organization/citation-style-names";

/** An invented book, the same in every language: only the style changes. */
const EXAMPLE = {
  type: "book",
  authors: [{ type: "person", family: "Vzorová", given: "Jana" }],
  editors: [],
  title: "Fiktivní smlouva",
  shortTitle: null,
  edition: { type: "number", number: 2 },
  volume: null,
  publisher: "Nakladatelství Příklad",
  place: "Praha",
  year: 2024,
  language: "cs",
} as const satisfies BookSource;

/** An invented decision: the national form is one of decisions and acts. */
const NATIONAL_EXAMPLE = {
  type: "decision",
  caseNumber: "99 Xxx 112/2024",
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  country: "CZE",
  court: "Vzorový soud",
  decisionDate: Temporal.PlainDate.from("2024-03-21"),
  decisionType: "rozsudek",
  ecli: null,
  name: null,
  paragraph: null,
  pincite: null,
} as const satisfies PrimarySource;

const exampleIn = (style: CitationStyleName): SelectionCitation | null => {
  if (style === NATIONAL_CITATION_STYLE) {
    const cited = citePrimarySource(NATIONAL_EXAMPLE, style);
    return cited === null ? null : punctuateCitation(cited);
  }
  const result = formatCitation({
    type: "literature",
    source: EXAMPLE,
    pinpoint: { type: "page", range: { first: "112", last: "112" } },
    form: { type: "footnote", note: { type: "first" } },
    style,
  });
  return result.type === "no-form"
    ? null
    : punctuateCitation(result.citation.runs);
};

/** An invented source as `style` cites it, with a book's title in italics. */
const StyleExample = ({ style }: { style: CitationStyleName }) => (
  <bdi dir="ltr" lang="cs">
    {exampleIn(style)?.sentence.map(({ emphasis, text }) =>
      emphasis ? (
        <em key={`italic:${text}`}>{text}</em>
      ) : (
        <span key={`plain:${text}`}>{text}</span>
      ),
    )}
  </bdi>
);

/** An invented source in the style in use, for under its select. */
export const CitationStyleExample = ({
  id,
  style,
}: {
  id: string;
  style: CitationStyleName;
}) => {
  const t = useTranslations();
  return (
    <p className="text-muted-foreground text-xs text-pretty" id={id}>
      {t("settings.organization.citationStyle.example")}{" "}
      <StyleExample style={style} />
    </p>
  );
};

type CitationStyleSelectProps = {
  /** The `CitationStyleExample` that describes the select. */
  exampleId: string;
  /** The element that names the select. */
  labelledBy: string;
  /** The style in use: the chosen one, else that of the jurisdiction. */
  style: CitationStyleName;
  choices: readonly OrganizationStyleChoice[];
  /**
   * What to store for another style than the one shown; null for the one the
   * country implies.
   */
  onChange: (stored: ReleasedCitationStyleId | null) => void;
  disabled: boolean;
  disabledReason: string;
};

/** The organization's citation style; each choice shows a source cited in it. */
export const CitationStyleSelect = ({
  choices,
  disabled,
  disabledReason,
  exampleId,
  labelledBy,
  onChange,
  style,
}: CitationStyleSelectProps) => {
  const t = useTranslations();
  const items = choices.map(({ style: value }) => ({
    value,
    label: t(CITATION_STYLE_NAMES[value]),
  }));
  return (
    <Select
      disabled={disabled}
      items={items}
      onValueChange={(value) => {
        const next = choices.find((choice) => choice.style === value);
        if (next !== undefined && next.style !== style) {
          onChange(next.stored);
        }
      }}
      value={style}
    >
      <SelectTrigger
        aria-describedby={exampleId}
        aria-labelledby={labelledBy}
        className="w-full"
        title={disabled ? disabledReason : undefined}
      >
        {/* The name alone: the example of the style in use stands below. */}
        <SelectValue>{t(CITATION_STYLE_NAMES[style])}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {items.map(({ label, value }) => (
          <SelectItem key={value} label={label} value={value}>
            <span className="flex min-w-0 flex-col py-0.5">
              <span>{label}</span>
              <span className="text-muted-foreground text-xs text-pretty">
                <StyleExample style={value} />
              </span>
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
};
