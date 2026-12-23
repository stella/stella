import { useTranslations } from "use-intl";

import { useFormatter } from "@/i18n/formatting-context";
import { formatValidityRange } from "@/lib/statutes/statute-format";

type PrintedWordingRangeProps = {
  /** Null where the statute states no date for the wording. */
  type: "from" | "until" | null;
  date: string | null;
};

/** Which days a printed wording covers, shown where a day settles on none. */
export const PrintedWordingRange = ({
  date,
  type,
}: PrintedWordingRangeProps) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <p className="reader-chrome text-muted-foreground text-xs">
      {type === null || date === null
        ? t("statutes.wordingVersionUnknown")
        : formatValidityRange({
            format,
            openEnded: t("statutes.openEnded"),
            validFrom: type === "from" ? date : null,
            validTo: type === "until" ? date : null,
          })}
    </p>
  );
};
