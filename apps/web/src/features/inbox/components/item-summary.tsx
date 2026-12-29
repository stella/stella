import { useTranslations } from "use-intl";

import {
  INBOX_GROUP,
  INBOX_ITEM_TYPE,
  INBOX_LIST,
  INBOX_REASON,
} from "@stll/api-contract/inbox";
import { SIGNAL_KIND } from "@stll/api-contract/signals";
import { parsePlainDate } from "@stll/time";
import { UserText } from "@stll/ui/bidi-text";
import { ListItemStatus } from "@stll/ui/list";

import type { ItemProps } from "@/features/inbox/components/item-actions";
import { useFormatter } from "@/i18n/formatting-context";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";

/** Why the item is on the reader's list. */
export const ItemReason = ({ row, view }: ItemProps) => {
  const t = useTranslations();
  if (view === INBOX_LIST.WITH_OTHERS) {
    return row.with ? <UserText>{row.with}</UserText> : t("common.unassigned");
  }
  if (row.cancelled) {
    return t("tasks.statusValues.cancelled");
  }
  if (row.passedOnBy) {
    return t("inbox.personal.passedBy", { name: row.passedOnBy });
  }
  if (row.reason === INBOX_REASON.NOBODYS) {
    return t("common.unassigned");
  }
  if (row.type === INBOX_ITEM_TYPE.TASK) {
    if (view === INBOX_LIST.DONE) {
      return row.isDeadline
        ? t("tasks.workTypeValues.deadline")
        : t("tasks.workTypeValues.task");
    }
    return row.isDeadline
      ? t("inbox.personal.yourDeadline")
      : t("inbox.personal.yourTask");
  }
  switch (row.signalKind) {
    case SIGNAL_KIND.HEARING_CHANGED:
      return view === INBOX_LIST.NEEDS_YOU
        ? t("inbox.personal.newHearing")
        : t("knowledge.agentSkills.icons.names.hearing");
    case SIGNAL_KIND.REQUEST_SUBMITTED:
      return row.askedBy && view !== INBOX_LIST.DONE
        ? t("inbox.personal.asks", { name: row.askedBy })
        : t("inbox.scout.manualRequest");
    case SIGNAL_KIND.DEADLINE_DETECTED:
      return t("inbox.scout.documentDeadlines");
    case SIGNAL_KIND.LAW_CHANGE:
      return t("inbox.scout.lawChange");
    case SIGNAL_KIND.CONTRACT_REVIEWED:
      return t("inbox.scout.documentReview");
    case SIGNAL_KIND.WORK_DEADLINE_AT_RISK:
    case SIGNAL_KIND.WORK_UNACKNOWLEDGED:
    case null:
      break;
  }
  return t("inbox.scout.workAttention");
};

export const ItemDay = (props: ItemProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const until = props.row.snoozedUntil;
  return (
    <>
      <ItemDate {...props} />
      {until && (
        <span className="text-muted-foreground text-xs">
          {t("inbox.snoozedUntil", {
            date: format.dateTime(
              new Date(until),
              MEDIUM_DATE_SHORT_TIME_FORMAT,
            ),
          })}
        </span>
      )}
    </>
  );
};

const ItemDate = ({ row, today, view }: ItemProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const day = row.day ? parsePlainDate(row.day) : null;
  if (!day) {
    return null;
  }
  const late = view !== INBOX_LIST.DONE && row.group === INBOX_GROUP.OVERDUE;
  const week = row.group === INBOX_GROUP.NEXT_DAYS;
  const date = day.toZonedDateTime("UTC").epochMilliseconds;
  const tone = week ? "warning" : "neutral";
  let label = format.dateTime(
    date,
    week
      ? { weekday: "long", timeZone: "UTC" }
      : { dateStyle: "medium", timeZone: "UTC" },
  );
  if (late && day.add({ days: 1 }).toString() === today) {
    label = t("inbox.personal.yesterday");
  } else if (today === row.day) {
    label = t("common.today");
  }
  return (
    <ListItemStatus tone={late ? "destructive" : tone}>{label}</ListItemStatus>
  );
};
