import { useTranslations } from "use-intl";

import { useTimePassed } from "@/hooks/use-time-passed";
import { useFormatter } from "@/i18n/formatting-context";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";

type LawSuggestionWaitProps = {
  className: string;
  /** Undefined from an API that does not say it yet. */
  until: string | null | undefined;
};

/** Until when a suggestion waits for a member's computer to write it. */
export const LawSuggestionWait = ({
  className,
  until,
}: LawSuggestionWaitProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const end =
    until === null || until === undefined ? undefined : new Date(until);
  // No event says that the wait is over.
  const over = useTimePassed(end);
  if (end === undefined || over) {
    return null;
  }
  return (
    <p className={className}>
      {t("inbox.lawChange.waiting", {
        date: format.dateTime(end, MEDIUM_DATE_SHORT_TIME_FORMAT),
      })}
    </p>
  );
};
