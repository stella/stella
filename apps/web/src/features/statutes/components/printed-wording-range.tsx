import { useTranslations } from "use-intl";

import { useStatuteWindowFormat } from "@/lib/statutes/use-statute-window-format";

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
  const { validityRange } = useStatuteWindowFormat();
  return (
    <p className="reader-chrome text-muted-foreground text-xs">
      {type === null || date === null
        ? t("statutes.wordingVersionUnknown")
        : validityRange({
            validFrom: type === "from" ? date : null,
            end:
              type === "until" ? { type: "ended", on: date } : { type: "open" },
          })}
    </p>
  );
};
