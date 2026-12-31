import { lastDayBefore } from "@stll/api-contract/statute-version";

import { wordingFromLabel } from "./printed-wording-date.logic";
import type { PrintedWordingDate } from "./printed-wording-date.logic";
import { useReaderMessages } from "./reader-adapters";

/** Which days a wording covers, above it; nothing where the day settled one. */
export const PrintedWordingDateLine = ({
  date: stated,
}: {
  date: PrintedWordingDate | undefined;
}) => {
  const messages = useReaderMessages();
  if (stated === undefined) {
    return null;
  }
  const { type } = stated;
  const date = messages.formatValidityDate(
    type === "until" && stated.date !== null
      ? lastDayBefore(stated.date)
      : stated.date,
  );
  let label = messages["statutes.wordingVersionUnknown"];
  if (date !== null && type !== null) {
    label =
      type === "from"
        ? wordingFromLabel(messages, stated.date, stated.windowEnd)
        : `– ${date}`;
  }
  return (
    <span
      className="reader-chrome text-muted-foreground block text-xs"
      data-slot="provision-card-wording-date"
    >
      {label}
    </span>
  );
};
