import { useTranslations } from "use-intl";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";
import type { LegislationWindowEnd } from "@stll/api-contract/legislation-expression";

import { useStatuteWindowFormat } from "@/lib/statutes/use-statute-window-format";

type PrintedWordingRangeProps = {
  end: LegislationWindowEnd;
  /** Null where the statute states no date for the wording. */
  type: "from" | "until" | null;
  date: string | null;
};

/** Which days a printed wording covers, shown where a day settles on none. */
export const PrintedWordingRange = ({
  end,
  date,
  type,
}: PrintedWordingRangeProps) => {
  const t = useTranslations();
  const { validityRange } = useStatuteWindowFormat();
  // A printed start has its own open window. Only the publisher's
  // stated limit on the enclosing wording qualifies that open reading.
  const printedEnd = legislationWindowEnd({
    versionValidTo: type === "until" ? date : null,
    claimCutoff: type === "from" && end.type === "stated-until" ? end.on : null,
    windowDispositionBasis: null,
  });
  return (
    <p className="reader-chrome text-muted-foreground text-xs">
      {type === null || date === null
        ? t("statutes.wordingVersionUnknown")
        : validityRange({
            validFrom: type === "from" ? date : null,
            end: printedEnd,
          })}
    </p>
  );
};
