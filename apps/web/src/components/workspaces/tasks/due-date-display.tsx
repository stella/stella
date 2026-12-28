import { useTranslations } from "use-intl";

import { isClosedTaskStatus } from "@stll/api-contract/entity-options";

import { useFormatter } from "@/i18n/formatting-context";
import { useIsPastOrganizationDay } from "@/lib/organization/organization-today";
import { UTC_MEDIUM_DATE_FORMAT } from "@/lib/relative-time";

export const DueDateDisplay = ({ date, taskStatus }: DueDateDisplayProps) => {
  const format = useFormatter();
  const t = useTranslations();
  const isPast = useIsPastOrganizationDay();
  const label = format.dateTime(
    new Date(`${date}T00:00:00Z`),
    UTC_MEDIUM_DATE_FORMAT,
  );

  return (
    <time dateTime={date}>
      {taskStatus !== undefined &&
      !isClosedTaskStatus(taskStatus) &&
      isPast(date)
        ? t.rich("tasks.overdueDueDate", {
            date: label,
            status: (text) => <span className="text-destructive">{text}</span>,
          })
        : label}
    </time>
  );
};

type DueDateDisplayProps = {
  date: string;
  /** Omit for dates that don't represent a task's current due state. */
  taskStatus?: string | null;
};
