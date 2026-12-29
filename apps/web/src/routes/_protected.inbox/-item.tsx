import { useId, useRef, useState } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import {
  INBOX_GROUP,
  INBOX_ITEM_TYPE,
  INBOX_LIST,
  INBOX_REASON,
} from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";
import { SIGNAL_KIND, SUGGESTION_KIND } from "@stll/api-contract/signals";
import { parsePlainDate } from "@stll/time";
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { useExternalSyncEffect, useMountLayoutEffect } from "@stll/ui/effects";
import { useLayoutMeasurement } from "@stll/ui/effects-dom";
import { Heading } from "@stll/ui/heading";
import { EllipsisIcon, XIcon } from "@stll/ui/icons";
import {
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemStatus,
  ListItemTitle,
} from "@stll/ui/list";
import { MatterIcon } from "@stll/ui/matter-icon";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TaskName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { DatePickerPopover } from "@/components/workspaces/tasks/task-metadata";
import { EvidenceBody } from "@/features/inbox/components/signal-inspector-view";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import type { InboxItem, InboxSignalDetail } from "@/lib/inbox/queries";
import { inboxSignalOptions } from "@/lib/inbox/queries";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { useQueryViewError } from "@/lib/use-query-view";
import { taskDetailOptions } from "@/lib/workspaces/queries/tasks";

import { ItemActions } from "./-item-actions";

export type ItemProps = {
  row: InboxItem;
  view: InboxList;
  today: string | null;
};

const Matter = ({ row }: { row: InboxItem }) =>
  row.matterName && row.workspaceId ? (
    <>
      <MatterIcon
        className="size-4 shrink-0"
        matter={{
          id: row.workspaceId,
          name: row.matterName,
          color: row.matterColor,
        }}
      />
      <TruncatedText>
        <UserText>{row.matterName}</UserText>
      </TruncatedText>
    </>
  ) : null;

const Reason = ({ row, view }: ItemProps) => {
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

const Day = (props: ItemProps) => {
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

export const ItemRow = ({
  open,
  onOpen,
  ...props
}: ItemProps & {
  open: boolean;
  onOpen: (trigger: HTMLButtonElement | null) => void;
}) => {
  const titleId = useId();
  const openRow = () => {
    const title = document.querySelector<HTMLButtonElement>(
      `#${CSS.escape(titleId)}`,
    );
    onOpen(title);
  };
  const { row } = props;
  return (
    <ListItem className="relative" surface={open ? "current" : "pressable"}>
      <ListItemContent>
        <ListItemTitle
          className="max-sm:[-webkit-line-clamp:2]"
          variant="statement"
        >
          <Button
            id={titleId}
            variant="ghost"
            size="inline"
            aria-expanded={open}
            className="static min-w-0 justify-start after:absolute after:inset-0"
            onClick={openRow}
          >
            <span className="text-start">
              <UserText>{row.title}</UserText>
            </span>
          </Button>
        </ListItemTitle>
        <span className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          <span>
            <Reason {...props} />
          </span>
          {row.matterName && (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Matter row={row} />
            </span>
          )}
          <span className="flex flex-wrap gap-2 sm:hidden">
            <Day {...props} />
          </span>
        </span>
      </ListItemContent>
      <ListItemActions>
        <span className="flex gap-2 max-sm:hidden">
          <Day {...props} />
        </span>
        {!open && <ItemActions {...props} onOpen={openRow} />}
      </ListItemActions>
    </ListItem>
  );
};

const TaskDetails = ({
  workspaceId,
  taskId,
}: {
  workspaceId: string;
  taskId: string;
}) => {
  const { activeOrganizationId: organizationId, id } = useAuthenticatedUser();
  const t = useTranslations();
  const detail = queryView(
    useQuery(taskDetailOptions({ workspaceId, taskId, organizationId })),
  );
  useQueryViewError(detail, "InboxTask:query");
  const people =
    detail.type === "items"
      ? detail.items.assignees.flatMap(({ user }) => (user ? [user] : []))
      : [];
  return (
    <>
      <QueryViewFeedback view={detail} />
      {detail.type === "items" && (
        <>
          {people.some((person) => person.id !== id) && (
            <DetailsGrid variant="list" orientation="horizontal">
              <DetailsItem label={t("tasks.assignees")}>
                <div className="flex min-w-0 flex-col gap-1">
                  {people.map((person) => (
                    <UserText key={person.id}>{person.name}</UserText>
                  ))}
                </div>
              </DetailsItem>
            </DetailsGrid>
          )}
          {detail.items.children.map((child) => (
            <p key={child.id} className="text-sm">
              <TaskName name={child.name} />
            </p>
          ))}
        </>
      )}
    </>
  );
};

const OpenSignal = ({
  onClose,
  ...props
}: ItemProps & { onClose: () => void }) => {
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const detail = queryView(
    useQuery(inboxSignalOptions(activeOrganizationId, id, props.row.id)),
  );
  useQueryViewError(detail, "InboxSignal:query");
  return (
    <Panel
      {...props}
      onClose={onClose}
      signal={detail.type === "items" ? detail.items : undefined}
      feedback={<QueryViewFeedback view={detail} />}
    />
  );
};

export const Opened = (props: ItemProps & { onClose: () => void }) =>
  props.row.type === INBOX_ITEM_TYPE.SIGNAL ? (
    <OpenSignal {...props} />
  ) : (
    <Panel {...props} />
  );

// Keep the quiet action measurable after it moves to the menu. The remaining
// controls may wrap on their own, especially for a long acknowledgement.
const taskActionsOverflow = (bar: HTMLDivElement) => {
  const style = getComputedStyle(bar);
  const pixels = (value: string) =>
    parseDecimalToken(value.replace(/px$/u, "")).unwrapOr(0);
  const controls = Array.from(bar.children).filter(
    (child) => child.clientWidth > 0,
  );
  const width = controls.reduce(
    (sum, child) => sum + child.getBoundingClientRect().width,
    0,
  );
  return (
    width + Math.max(controls.length - 1, 0) * pixels(style.columnGap) >
    bar.clientWidth - pixels(style.paddingLeft) - pixels(style.paddingRight)
  );
};

const Panel = ({
  onClose,
  signal,
  feedback,
  ...props
}: ItemProps & {
  onClose: () => void;
  signal?: InboxSignalDetail | undefined;
  feedback?: ReactNode;
}) => {
  const [chosen, setChosen] = useState<string | null>(null);
  const canResolve = usePermissions({ signal: ["resolve"] });
  const work = signal?.suggestions.find(
    (s) => s.kind === SUGGESTION_KIND.CREATE_TASK,
  );
  const date = chosen ?? work?.dueAt?.slice(0, 10) ?? null;
  const dateId = useId();
  const { row } = props;
  const t = useTranslations();
  const panelRef = useRef<HTMLElement>(null);
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const inMenu = useLayoutMeasurement(
    footer,
    taskActionsOverflow,
    [row, props.view, t],
    false,
  );
  const inspectTask = () => {
    if (!row.workspaceId) {
      return;
    }
    onClose();
    useInspectorTabsStore.getState().openTask({
      taskId: row.id,
      workspaceId: row.workspaceId,
      label: row.title,
    });
  };
  useMountLayoutEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  });
  useExternalSyncEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        event.target instanceof Node &&
        panelRef.current?.contains(event.target)
      ) {
        onClose();
      }
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);
  return (
    <aside
      tabIndex={-1}
      ref={panelRef}
      aria-label={row.title}
      className="bg-background flex min-h-0 flex-col border-s max-lg:absolute max-lg:inset-0 max-lg:border-0 lg:w-[26rem]"
    >
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 ps-5 pe-2">
        <span className="text-muted-foreground inline-flex min-w-0 items-center gap-1.5 text-sm">
          <Matter row={row} />
        </span>
        {row.type === INBOX_ITEM_TYPE.TASK && row.workspaceId && inMenu && (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  className="ms-auto"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("common.actions")}
                />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup>
              <MenuItem onClick={inspectTask}>
                {t("inbox.personal.openTask")}
              </MenuItem>
            </MenuPopup>
          </Menu>
        )}
        <Button
          aria-label={t("common.close")}
          onClick={onClose}
          size="icon-sm"
          variant="ghost"
        >
          <XIcon />
        </Button>
      </div>
      <ScrollArea axis="vertical" className="flex-1">
        <div className="flex flex-col gap-6 px-5 pt-3 pb-6">
          <div className="flex flex-col gap-1.5">
            <Heading level={2} variant="display">
              <UserText>{row.title}</UserText>
            </Heading>
            <p className="text-muted-foreground flex flex-wrap items-center gap-2 text-sm">
              <Reason {...props} />
              <Day {...props} />
            </p>
          </div>
          {row.type === INBOX_ITEM_TYPE.TASK && row.workspaceId && (
            <TaskDetails workspaceId={row.workspaceId} taskId={row.id} />
          )}
          {feedback}
          {signal && (
            <div className="flex flex-col gap-4 text-sm">
              {signal.evidence.kind === SIGNAL_KIND.REQUEST_SUBMITTED &&
              signal.evidence.attachments.length === 0 ? (
                <UserText as="p" className="text-pretty whitespace-pre-wrap">
                  {signal.evidence.description}
                </UserText>
              ) : (
                <EvidenceBody signal={signal} evidence={signal.evidence} />
              )}
              {work && canResolve && props.view === INBOX_LIST.NEEDS_YOU && (
                <div className="flex flex-wrap items-center gap-2">
                  <span id={dateId} className="text-muted-foreground shrink-0">
                    {work.dueAt
                      ? t("tasks.dueDate")
                      : t("inbox.personal.optionalDate")}
                  </span>
                  <DatePickerPopover
                    day="organization"
                    className="min-w-36 flex-1"
                    variant="field"
                    yearlessDate="next"
                    labelledBy={dateId}
                    value={date}
                    hideClear={Boolean(work.dueAt)}
                    onChange={setChosen}
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </ScrollArea>
      {row.type === INBOX_ITEM_TYPE.TASK ? (
        <ItemActions
          {...props}
          taskPanel={{ setFooter, inspectTask, inMenu }}
        />
      ) : (
        signal && <ItemActions {...props} signal={signal} chosen={date} />
      )}
    </aside>
  );
};
