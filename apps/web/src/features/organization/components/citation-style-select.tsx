import { useTranslations } from "use-intl";

import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import type {
  CitationStyleName,
  OrganizationStyleChoice,
} from "@stll/citations/citation-style";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { citationStyleExample } from "@/features/organization/components/citation-style-example.logic";
import type { CitationStyleExample } from "@/features/organization/components/citation-style-example.logic";
import { CITATION_STYLE_NAMES } from "@/lib/organization/citation-style-names";

type CitationStyleExampleProps = { example: CitationStyleExample };

/** An invented source as its style cites it, with a book's title in italics. */
const ExampleText = ({
  example: { citation, language },
}: CitationStyleExampleProps) => (
  <bdi dir="ltr" lang={language}>
    {citation.sentence.map(({ emphasis, text }) =>
      emphasis ? (
        <em key={`italic:${text}`}>{text}</em>
      ) : (
        <span key={`plain:${text}`}>{text}</span>
      ),
    )}
  </bdi>
);

/** The example of the style in use, for under its select. */
export const CitationStyleExampleLine = ({
  example,
  id,
  compact = false,
}: CitationStyleExampleProps & { id: string; compact?: boolean }) => {
  const t = useTranslations();
  if (compact) {
    return (
      <TruncatedText
        className="text-muted-foreground max-w-full self-start text-xs"
        id={id}
      >
        <ExampleText example={example} />
      </TruncatedText>
    );
  }
  return (
    <p className="text-muted-foreground text-xs text-pretty" id={id}>
      {t("settings.organization.citationStyle.example")}{" "}
      <ExampleText example={example} />
    </p>
  );
};

type CitationStyleSelectProps = {
  variant?: "field" | "row";
  /** The `CitationStyleExampleLine` that describes the select, where one does. */
  exampleId: string | undefined;
  /** The element that names the select. */
  labelledBy: string;
  /** The organization's primary country, for the national form's example. */
  country: string | null;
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
  variant = "field",
  choices,
  country,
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
    example: citationStyleExample({ country, style: value }),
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
        variant="field"
        className={cn(
          variant === "field"
            ? "w-full"
            : "w-60 max-sm:w-fit max-sm:max-w-44 max-sm:min-w-0",
        )}
        title={disabled ? disabledReason : undefined}
      >
        <SelectValue>
          <TruncatedText>
            {variant === "row" && style === "cz"
              ? t("settings.organization.citationStyle.shortCzech")
              : t(CITATION_STYLE_NAMES[style])}
          </TruncatedText>
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {items.map(({ example, label, value }) => (
          <SelectItem key={value} label={label} value={value}>
            <span className="flex min-w-0 flex-col py-0.5">
              <span>{label}</span>
              {example !== null && (
                <span className="text-muted-foreground text-xs text-pretty">
                  <ExampleText example={example} />
                </span>
              )}
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
};
