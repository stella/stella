import { useRef, useState } from "react";

import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  INBOX_GROUP,
  INBOX_GROUPS,
  INBOX_LIST,
} from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";
import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useLayoutSyncEffect,
} from "@stll/ui/effects";
import { ListDayHeading } from "@stll/ui/list-shell";
import { ScrollArea } from "@stll/ui/scroll-area";
import { useIsMobile } from "@stll/ui/use-mobile";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { isPageEscape, isPopupOpen } from "@/components/page-escape";
import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import { dismissAgendaItem, openAgendaItem } from "@/features/inbox/agenda-tab";
import {
  agendaItemKey,
  itemOpenedFromAgenda,
  openAgendaItemKey,
} from "@/features/inbox/agenda-tab.logic";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import {
  inboxCountOptions,
  inboxItemOptions,
  inboxPageOptions,
} from "@/lib/inbox/queries";
import type { InboxItem } from "@/lib/inbox/queries";
import { useOrganizationToday } from "@/lib/organization/organization-today";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { InboxRowsPending, InboxShell } from "./-inbox.pending";
import { ItemRow } from "./-item";
import { InboxTabs } from "./-tabs";

/** The inspector's own element, which stays mounted from one tab to the next. */
const inspectorPane = () =>
  document.querySelector<HTMLElement>('[data-slot="inspector"]');

/** Escape in a field belongs to what is being typed there. */
const isEditing = (target: HTMLElement) =>
  target.isContentEditable || target.matches("input, textarea, select");

export function InboxPage() {
  const { activeOrganizationId, id } = useAuthenticatedUser();
  return (
    <PersonalInbox
      key={JSON.stringify([activeOrganizationId, id])}
      organizationId={activeOrganizationId}
      userId={id}
    />
  );
}

function PersonalInbox({
  organizationId,
  userId,
}: {
  organizationId: string;
  userId: string;
}) {
  const t = useTranslations();
  const format = useFormatter();
  const queryClient = useQueryClient();
  const [view, setView] = useState<InboxList>(INBOX_LIST.NEEDS_YOU);
  const counts = queryView(useQuery(inboxCountOptions(organizationId, userId)));
  useQueryViewError(counts, "InboxPage:counts");
  const list = useInfiniteQuery(inboxPageOptions(organizationId, userId, view));
  const result = queryView(list);
  useQueryViewError(result, "InboxPage:list");
  const calendar = useOrganizationToday();
  const today = calendar.type === "items" ? calendar.items : null;
  const rows =
    result.type === "items"
      ? result.items.pages.flatMap((page) => page.items)
      : [];
  const openKey = useInspectorTabsStore(openAgendaItemKey);
  const current = rows.find((item) => agendaItemKey(item) === openKey);
  // Its row may be on another list, or gone: answered by someone else.
  const isItemOpen =
    useInspectorTabsStore((state) => itemOpenedFromAgenda(state) !== null) ||
    current !== undefined;
  const trigger = useRef<HTMLButtonElement | null>(null);
  const listFocus = useRef<HTMLElement | null>(null);
  const listPane = useRef<HTMLDivElement>(null);
  // On a phone the inspector is a sheet, which moves the focus itself.
  const isPhone = useIsMobile();
  const open = (row: InboxItem, button: HTMLButtonElement | null) => {
    openAgendaItem({
      row,
      list: view,
      focus: isPhone ? "stays" : "inspector",
    });
    trigger.current = button;
    // The list has just read what the open item asks for by itself.
    queryClient.setQueryData(
      inboxItemOptions({ organizationId, userId, list: view, item: row })
        .queryKey,
      { item: row },
      { updatedAt: list.dataUpdatedAt },
    );
  };
  // Read before the popup hears the key: by the time the key reaches this
  // page's own listener, the popup may be closed already.
  const popupTakesEscape = useRef(false);
  const notePopup = useLatestCallback((event: KeyboardEvent) => {
    popupTakesEscape.current = event.key === "Escape" && isPopupOpen();
  });
  const closeOnEscape = useLatestCallback((event: KeyboardEvent) => {
    const item =
      current ?? itemOpenedFromAgenda(useInspectorTabsStore.getState());
    if (
      item &&
      !event.defaultPrevented &&
      !popupTakesEscape.current &&
      isPageEscape(event) &&
      event.target instanceof HTMLElement &&
      !isEditing(event.target) &&
      [inspectorPane(), listPane.current].some((pane) =>
        pane?.contains(event.target instanceof Node ? event.target : null),
      ) &&
      dismissAgendaItem(item) === "stays"
    ) {
      listPane.current
        ?.querySelector<HTMLElement>('[aria-expanded="true"]')
        ?.focus();
    }
  });
  useExternalSyncEffect(() => {
    document.addEventListener("keydown", notePopup, { capture: true });
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("keydown", notePopup, { capture: true });
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [closeOnEscape, notePopup]);
  // An answered item can leave the list while its row or its tab has focus.
  useLayoutSyncEffect(() => {
    const closed = isItemOpen ? null : trigger.current;
    const removed =
      listFocus.current !== null && !listFocus.current.isConnected;
    if (!closed && !removed) {
      return;
    }
    listFocus.current = null;
    const { activeElement } = document;
    if (
      activeElement === document.body ||
      (!isItemOpen && activeElement === inspectorPane())
    ) {
      if (closed?.isConnected) {
        closed.focus();
      } else {
        const pane = listPane.current;
        (
          pane?.querySelector<HTMLElement>(
            '[role="tab"][aria-selected="true"]',
          ) ?? pane?.querySelector("button")
        )?.focus();
      }
    }
    if (!isItemOpen) {
      trigger.current = null;
    }
  }, [isItemOpen, list.data, view]);
  const count = (n: number) => (
    <span className="text-muted-foreground tabular-nums">
      {format.number(n)}
    </span>
  );
  const headings = {
    [INBOX_GROUP.OVERDUE]: t("tasks.overdue"),
    [INBOX_GROUP.TODAY]: t("common.today"),
    [INBOX_GROUP.NO_DATE]: t("inbox.personal.noDate"),
    [INBOX_GROUP.NEXT_DAYS]: t("inbox.personal.nextDays"),
  };
  const sections =
    view === INBOX_LIST.NEEDS_YOU
      ? INBOX_GROUPS.flatMap((group) => {
          const items = rows.filter((row) => row.group === group);
          return items.length
            ? [{ key: group, title: headings[group], items }]
            : [];
        })
      : [{ key: view, title: null, items: rows }];
  const emptyLabel = {
    [INBOX_LIST.NEEDS_YOU]: "inbox.personal.empty",
    [INBOX_LIST.WITH_OTHERS]: "inbox.personal.waiting",
    [INBOX_LIST.LATER]: "common.empty",
    [INBOX_LIST.DONE]: "inbox.personal.finished",
  } as const;
  return (
    <InboxShell>
      <div
        ref={listPane}
        onFocusCapture={(event) => {
          listFocus.current = event.target;
        }}
        className="flex min-w-0 flex-1 flex-col overflow-hidden"
      >
        <div className="px-4 pt-2" data-slot="inbox-tabs">
          <InboxTabs
            view={view}
            onSelect={setView}
            needsYou={
              counts.type === "items" ? count(counts.items.needsYou) : null
            }
            others={
              counts.type === "items" ? count(counts.items.withOthers) : null
            }
          />
        </div>
        <SettledQueryViewFeedback view={counts} />
        <ScrollArea
          axis="vertical"
          key={view}
          data-slot={result.type === "pending" ? undefined : "inbox-rows"}
          className="min-h-0 flex-1"
        >
          {result.type === "pending" ? (
            <InboxRowsPending />
          ) : (
            <SettledQueryViewFeedback
              view={result}
              onRetry={
                list.isFetchNextPageError ? list.fetchNextPage : undefined
              }
            />
          )}
          {result.type === "items" &&
            !queryViewError(result) &&
            rows.length === 0 && (
              <p className="text-muted-foreground p-8 text-center text-sm">
                {t(emptyLabel[view])}
              </p>
            )}
          {sections.map(
            ({ key, title, items }) =>
              items.length > 0 && (
                <section className="border-b" key={key}>
                  {title && <ListDayHeading>{title}</ListDayHeading>}
                  <ul className="divide-y">
                    {items.map((row) => (
                      <ItemRow
                        key={agendaItemKey(row)}
                        row={row}
                        view={view}
                        today={today}
                        open={current === row}
                        onOpen={(button) => open(row, button)}
                      />
                    ))}
                  </ul>
                </section>
              ),
          )}
          {list.hasNextPage && (
            <div className="flex justify-center">
              <Button
                variant="ghost"
                disabled={list.isFetchingNextPage}
                disabledReason={t("common.loading")}
                onClick={() =>
                  detached(list.fetchNextPage(), "inbox.fetch-next-page")
                }
              >
                {t("common.loadMore")}
              </Button>
            </div>
          )}
          {view === INBOX_LIST.NEEDS_YOU &&
            counts.type === "items" &&
            counts.items.later > 0 && (
              <Button
                className="m-2"
                variant="ghost"
                onClick={() => setView(INBOX_LIST.LATER)}
              >
                {t("inbox.personal.later")} {count(counts.items.later)}
              </Button>
            )}
        </ScrollArea>
      </div>
    </InboxShell>
  );
}
