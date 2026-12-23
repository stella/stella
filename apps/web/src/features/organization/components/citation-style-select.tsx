import { useId } from "react";

import { useTranslations } from "use-intl";

import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";
import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import type { BookSource } from "@stll/citations/citation-source";
import { closedCitation } from "@stll/citations/citation-text";
import { formatCitation } from "@stll/citations/format-citation";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import type { TranslationKey } from "@/i18n/types";

const STYLE_NAMES = {
  cz: "settings.organization.citationStyle.styles.cz",
  eu: "settings.organization.citationStyle.styles.eu",
  oscola: "settings.organization.citationStyle.styles.oscola",
} as const satisfies Record<ReleasedCitationStyleId, TranslationKey>;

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

/** The invented book as `style` cites it, with its title in italics. */
const StyleExample = ({ style }: { style: ReleasedCitationStyleId }) => {
  const result = formatCitation({
    type: "literature",
    source: EXAMPLE,
    pinpoint: { type: "page", range: { first: "112", last: "112" } },
    form: { type: "footnote", note: { type: "first" } },
    style,
  });
  if (result.type === "no-form") {
    return null;
  }
  return (
    <bdi dir="ltr" lang="cs">
      {closedCitation(result.citation).runs.map(({ style: face, text }) =>
        face === "italic" ? (
          <em key={`italic:${text}`}>{text}</em>
        ) : (
          <span key={`plain:${text}`}>{text}</span>
        ),
      )}
    </bdi>
  );
};

type CitationStyleSelectProps = {
  /** The style in use: the chosen one, else that of the jurisdiction. */
  style: ReleasedCitationStyleId;
  /** Another style was picked; the one already shown never is. */
  onChange: (next: ReleasedCitationStyleId) => void;
  disabled: boolean;
  disabledReason: string;
};

/** The organization's citation style, and an invented book cited in it. */
export const CitationStyleSelect = ({
  disabled,
  disabledReason,
  onChange,
  style,
}: CitationStyleSelectProps) => {
  const t = useTranslations();
  const id = useId();
  const exampleId = useId();
  const items = RELEASED_CITATION_STYLE_IDS.map((value) => ({
    value,
    label: t(STYLE_NAMES[value]),
  }));
  return (
    <>
      <Label className="sr-only" htmlFor={id}>
        {t("settings.organization.citationStyle.title")}
      </Label>
      <Select
        disabled={disabled}
        items={items}
        onValueChange={(value) => {
          const next = RELEASED_CITATION_STYLE_IDS.find(
            (known) => known === value,
          );
          if (next !== undefined && next !== style) {
            onChange(next);
          }
        }}
        value={style}
      >
        <SelectTrigger
          aria-describedby={exampleId}
          className="w-full"
          id={id}
          title={disabled ? disabledReason : undefined}
        >
          {/* The name alone: the example of the style in use stands below. */}
          <SelectValue>{t(STYLE_NAMES[style])}</SelectValue>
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
      <p className="text-muted-foreground text-sm text-pretty" id={exampleId}>
        {t("settings.organization.citationStyle.example")}{" "}
        <span className="text-foreground">
          <StyleExample style={style} />
        </span>
      </p>
    </>
  );
};
