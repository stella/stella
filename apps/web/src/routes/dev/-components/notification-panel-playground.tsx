import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { BellIcon } from "@stll/ui/icons";
import { Popover, PopoverTrigger } from "@stll/ui/popover";

import { NotificationPanel } from "@/components/notification-bell";
import type { Notification } from "@/lib/notifications/notification-queries";
import { toSafeId } from "@/lib/safe-id";

const ago = (minutes: number): string =>
  Temporal.Now.instant().subtract({ minutes }).toString();

const notificationId = (n: number) =>
  toSafeId<"notification">(
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  );

const PLACE_ID = "00000000-0000-4000-8000-000000000100";

const items = [
  {
    id: notificationId(1),
    kind: "mention",
    metadata: { actorName: "Tomás Novak" },
    entityType: "task",
    entityId: PLACE_ID,
    workspaceId: toSafeId<"workspace">(PLACE_ID),
    commentId: null,
    documentComment: null,
    readAt: null,
    createdAt: ago(4),
    item: { status: "available", name: "Share purchase agreement" },
    muteState: "unmuted",
    unreadEventCount: 3,
  },
  {
    id: notificationId(2),
    kind: "task_assigned",
    metadata: { actorName: "Clara Novak" },
    entityType: "task",
    entityId: PLACE_ID,
    workspaceId: toSafeId<"workspace">(PLACE_ID),
    commentId: null,
    documentComment: null,
    readAt: null,
    createdAt: ago(190),
    item: { status: "available", name: "Confirm the seller's shareholding" },
    muteState: "muted",
    unreadEventCount: 1,
  },
  {
    id: notificationId(3),
    kind: "flow_run_awaiting_approval",
    metadata: { flowName: "Share purchase agreement review" },
    entityType: "flow_run",
    entityId: PLACE_ID,
    workspaceId: toSafeId<"workspace">(PLACE_ID),
    commentId: null,
    documentComment: null,
    readAt: null,
    createdAt: ago(60 * 26),
    item: { status: "available", name: null },
    muteState: null,
    unreadEventCount: 1,
  },
  {
    id: notificationId(4),
    kind: "comment",
    metadata: { actorName: "Jan Dvořák" },
    entityType: "task",
    entityId: PLACE_ID,
    workspaceId: toSafeId<"workspace">(PLACE_ID),
    commentId: null,
    documentComment: null,
    readAt: ago(60 * 40),
    createdAt: ago(60 * 50),
    item: { status: "available", name: "Disclosure letter" },
    muteState: "unmuted",
    unreadEventCount: 0,
  },
  {
    id: notificationId(5),
    kind: "comment",
    metadata: { actorName: "Eva Schmidt" },
    entityType: "task",
    entityId: PLACE_ID,
    workspaceId: toSafeId<"workspace">(PLACE_ID),
    commentId: null,
    documentComment: null,
    readAt: ago(60 * 70),
    createdAt: ago(60 * 80),
    item: { status: "unavailable" },
    muteState: "unmuted",
    unreadEventCount: 0,
  },
  {
    id: notificationId(6),
    kind: "announcement",
    metadata: { title: "Matters can now hold sub-folders" },
    entityType: null,
    entityId: null,
    commentId: null,
    documentComment: null,
    workspaceId: null,
    readAt: ago(60 * 24 * 6),
    createdAt: ago(60 * 24 * 7),
    item: { status: "none" },
    muteState: null,
    unreadEventCount: 0,
  },
] as const satisfies readonly Notification[];

const noop = () => undefined;

/** The bell and its popup over fixture rows: unread and read, several events
 *  of one item, a person's action and the system's, and an item that is gone. */
export const NotificationPanelPlayground = () => (
  <section
    className="flex min-h-[40rem] w-full justify-end p-4"
    data-playground-section="notification-panel"
  >
    <Popover>
      <PopoverTrigger
        render={<Button size="icon-sm" title="Notifications" variant="ghost" />}
      >
        <BellIcon className="size-4" />
      </PopoverTrigger>
      <NotificationPanel
        hasOlder={false}
        isFetchingOlder={false}
        items={[...items]}
        listError={null}
        onLoadOlder={noop}
        onMarkAllRead={noop}
        onMute={noop}
        onRead={noop}
        onRetry={noop}
        placement="toolbar"
        unreadCount={3}
      />
    </Popover>
  </section>
);
