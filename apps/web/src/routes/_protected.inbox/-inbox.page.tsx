import { useRef, useState } from "react";

import {
  hashKey,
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
import { useExternalSyncEffect, useLayoutSyncEffect } from "@stll/ui/effects";
import { ListDayHeading } from "@stll/ui/list-shell";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { inboxCountOptions, inboxPageOptions } from "@/lib/inbox/queries";
import type { InboxItem } from "@/lib/inbox/queries";
import { useOrganizationToday } from "@/lib/organization/organization-today";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { InboxRowsPending, InboxShell } from "./-inbox.pending";
import { ItemRow, Opened } from "./-item";
import { InboxTabs } from "./-tabs";

const itemKey = (item: InboxItem) => [item.type, item.id].join(":");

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
  const [selected, select] = useState<string | null>(null);
  const client = useQueryClient();
  // Only disappearance of this row ends its selection. A subsequent refresh
  // can bring the row back without reopening its panel and stealing focus.
  useExternalSyncEffect(() => {
    if (selected === null) {
      return undefined;
    }
    const { queryKey } = inboxPageOptions(organizationId, userId, view);
    const hash = hashKey(queryKey);
    return client.getQueryCache().subscribe((event) => {
      if (
        event.query.queryHash !== hash ||
        (event.type !== "removed" &&
          !(event.type === "updated" && event.action.type === "success"))
      ) {
        return;
      }
      const data = client.getQueryData(queryKey);
      if (
        !data?.pages.some((page) =>
          page.items.some((item) => itemKey(item) === selected),
        )
      ) {
        select((key) => (key === selected ? null : key));
      }
    });
  }, [client, organizationId, userId, view, selected]);
  const choose = (next: InboxList) => {
    select(null);
    setView(next);
  };
  const current = rows.find((item) => itemKey(item) === selected);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const listFocus = useRef<HTMLElement | null>(null);
  const listPane = useRef<HTMLDivElement>(null);
  // A completed item can disappear while focus is still in its panel.
  useLayoutSyncEffect(() => {
    const closed = current ? null : trigger.current;
    const removed =
      listFocus.current !== null && !listFocus.current.isConnected;
    if (!closed && !removed) {
      return;
    }
    listFocus.current = null;
    if (document.activeElement === document.body) {
      if (closed && closed.isConnected) {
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
    if (!current) {
      trigger.current = null;
    }
  }, [current, list.data, view]);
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
        className={cn(
          "flex min-w-0 flex-1 flex-col overflow-hidden",
          current && "max-lg:hidden",
        )}
      >
        <div className="px-4 pt-2" data-slot="inbox-tabs">
          <InboxTabs
            view={view}
            onSelect={choose}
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
                        key={itemKey(row)}
                        row={row}
                        view={view}
                        today={today}
                        open={current === row}
                        onOpen={(button) => {
                          trigger.current = button;
                          select(itemKey(row));
                        }}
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
                onClick={() => choose(INBOX_LIST.LATER)}
              >
                {t("inbox.personal.later")} {count(counts.items.later)}
              </Button>
            )}
        </ScrollArea>
      </div>
      {current && (
        <Opened
          key={itemKey(current)}
          row={current}
          view={view}
          today={today}
          onClose={() => select(null)}
        />
      )}
    </InboxShell>
  );
}
