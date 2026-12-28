"use client";

import { Fragment, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { BellIcon, CheckCheckIcon } from "../icons";
import { Button } from "./button";
import { notificationHistory } from "./notification-panel.logic";
import type {
  HistoryItem,
  NotificationFilter,
} from "./notification-panel.logic";
import { PopoverPopup, PopoverTitle, PopoverTrigger } from "./popover";
import { ScrollArea } from "./scroll-area";
import { Separator } from "./separator";
import { SidebarMenuButton } from "./sidebar";
import { Tabs, TabsList, TabsTab } from "./tabs";

/** Where the bell stands: an icon in a toolbar, or a named row at the
 *  sidebar's foot, in its rail and its open form alike. */
type NotificationBellPlacement = "sidebar" | "toolbar";

const PANEL_POSITION = {
  sidebar: { align: "end", side: "inline-end" },
  toolbar: { align: "end", side: "bottom" },
} as const satisfies Record<
  NotificationBellPlacement,
  Pick<ComponentProps<typeof PopoverPopup>, "align" | "side">
>;

const NotificationBellTrigger = ({
  placement,
  title,
  unreadLabel,
}: {
  placement: NotificationBellPlacement;
  title: string;
  unreadLabel: string | null;
}) => {
  const name = unreadLabel ?? title;
  const bell = (
    <span className="relative shrink-0">
      <BellIcon className="size-4" />
      {unreadLabel !== null && (
        <span
          aria-hidden
          className="bg-primary absolute -end-0.5 -top-0.5 size-1.5 rounded-full"
        />
      )}
    </span>
  );
  if (placement === "toolbar") {
    return (
      <PopoverTrigger
        render={
          <Button
            aria-label={name}
            size="icon-sm"
            title={title}
            variant="ghost"
          />
        }
      >
        {bell}
      </PopoverTrigger>
    );
  }
  return (
    <PopoverTrigger
      render={
        <SidebarMenuButton
          aria-label={name}
          className="data-popup-open:bg-sidebar-accent"
          size="sm"
          tooltip={title}
        />
      }
    >
      {bell}
      <span>{title}</span>
    </PopoverTrigger>
  );
};

type NotificationPanelLabels = {
  all: string;
  empty: string;
  emptyUnread: string;
  loadOlder: string;
  loading: string;
  loadingMore: string;
  markAllRead: string;
  retry: string;
  title: string;
  unread: string;
};

type HistoryProps<T extends HistoryItem> = {
  errorMessage: string | null;
  hasOlder: boolean;
  items: readonly T[] | null;
  labels: NotificationPanelLabels;
  onRetry: () => void;
  /** Render a list item. Navigation and read receipts belong to the caller. */
  renderRow: (item: T) => ReactNode;
};

type NotificationPanelProps<T extends HistoryItem> = HistoryProps<T> & {
  isFetchingOlder: boolean;
  onLoadOlder: () => void;
  onMarkAllRead: () => void;
  placement: NotificationBellPlacement;
  /** Localized total across all pages, or null when nothing is unread. */
  unreadBadgeText: string | null;
};

const NotificationPanel = <T extends HistoryItem>({
  hasOlder,
  isFetchingOlder,
  items,
  errorMessage,
  labels,
  onLoadOlder,
  onMarkAllRead,
  renderRow,
  onRetry,
  placement,
  unreadBadgeText,
}: NotificationPanelProps<T>) => {
  const [filter, setFilter] = useState<NotificationFilter>("all");
  return (
    <PopoverPopup
      {...PANEL_POSITION[placement]}
      className="w-96 max-w-[calc(100vw-1rem)]"
      padding="none"
    >
      <div className="flex flex-col gap-3 px-4 pt-3.5 pb-3">
        <div className="flex items-center justify-between gap-2">
          <PopoverTitle className="text-base leading-(--text-base--line-height)">
            {labels.title}
          </PopoverTitle>
          {unreadBadgeText !== null && (
            <Button
              aria-label={labels.markAllRead}
              className="-me-1.5"
              onClick={onMarkAllRead}
              size="icon-sm"
              title={labels.markAllRead}
              variant="ghost"
            >
              <CheckCheckIcon className="size-4" />
            </Button>
          )}
        </div>
        <Tabs
          onValueChange={(value: NotificationFilter) => {
            setFilter(value);
          }}
          value={filter}
        >
          <TabsList>
            <TabsTab value="all">{labels.all}</TabsTab>
            <TabsTab value="unread">
              {labels.unread}
              {unreadBadgeText !== null && (
                <span className="text-muted-foreground tabular-nums">
                  {unreadBadgeText}
                </span>
              )}
            </TabsTab>
          </TabsList>
        </Tabs>
      </div>
      <Separator />
      <ScrollArea
        axis="vertical"
        className="h-auto [&_[data-slot=scroll-area-viewport]]:max-h-[min(32rem,70dvh)]"
      >
        <div className="py-1.5">
          <NotificationPanelBody
            filter={filter}
            hasOlder={hasOlder}
            items={items}
            errorMessage={errorMessage}
            renderRow={renderRow}
            labels={labels}
            onRetry={onRetry}
          />
          {hasOlder && items !== null && errorMessage === null && (
            <div className="px-3 py-1.5">
              <Button
                className="w-full"
                disabled={isFetchingOlder}
                disabledReason={labels.loadingMore}
                onClick={onLoadOlder}
                size="sm"
                variant="ghost"
              >
                {labels.loadOlder}
              </Button>
            </div>
          )}
        </div>
      </ScrollArea>
    </PopoverPopup>
  );
};

const NotificationPanelBody = <T extends HistoryItem>({
  filter,
  hasOlder,
  items,
  errorMessage,
  labels,
  renderRow,
  onRetry,
}: HistoryProps<T> & { filter: NotificationFilter }) => {
  const history = notificationHistory({
    errorMessage,
    filter,
    hasOlder,
    items,
  });
  if (history.type === "error") {
    return (
      <div className="text-muted-foreground flex flex-col items-center gap-3 px-3 py-6 text-center text-sm">
        <p>{history.message}</p>
        <Button onClick={onRetry} size="sm" variant="outline">
          {labels.retry}
        </Button>
      </div>
    );
  }

  if (history.type === "loading") {
    return (
      <p
        className="text-muted-foreground px-4 py-8 text-center text-sm"
        role="status"
      >
        {labels.loading}
      </p>
    );
  }
  if (history.type === "more") {
    return null;
  }
  if (history.type === "empty") {
    return (
      <p className="text-muted-foreground px-4 py-8 text-center text-sm">
        {history.filter === "unread" ? labels.emptyUnread : labels.empty}
      </p>
    );
  }

  return (
    <ul className="flex flex-col">
      {history.items.map((item) => (
        <Fragment key={item.id}>{renderRow(item)}</Fragment>
      ))}
    </ul>
  );
};
export { NotificationBellTrigger, NotificationPanel };
export type {
  NotificationBellPlacement,
  NotificationPanelLabels,
  NotificationPanelProps,
};
