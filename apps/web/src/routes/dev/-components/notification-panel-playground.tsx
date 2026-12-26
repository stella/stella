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

const items = [
  {
    id: notificationId(1),
    kind: "mention",
    metadata: { actorName: "Eva Schmidt" },
    entityType: null,
    entityId: null,
    commentId: null,
    documentComment: null,
    workspaceId: null,
    readAt: null,
    createdAt: ago(12),
  },
  {
    id: notificationId(2),
    kind: "flow_run_awaiting_approval",
    metadata: { flowName: "Share purchase agreement review" },
    entityType: null,
    entityId: null,
    commentId: null,
    documentComment: null,
    workspaceId: null,
    readAt: null,
    createdAt: ago(95),
  },
  {
    id: notificationId(3),
    kind: "task_assigned",
    metadata: { actorName: "Tomás Novak" },
    entityType: null,
    entityId: null,
    commentId: null,
    documentComment: null,
    workspaceId: null,
    readAt: null,
    createdAt: ago(60 * 26),
  },
  {
    id: notificationId(4),
    kind: "report_export_succeeded",
    metadata: {},
    entityType: null,
    entityId: null,
    commentId: null,
    documentComment: null,
    workspaceId: null,
    readAt: ago(60 * 40),
    createdAt: ago(60 * 50),
  },
  {
    id: notificationId(5),
    kind: "flow_run_failed",
    metadata: { flowName: "Due diligence summary" },
    entityType: null,
    entityId: null,
    commentId: null,
    documentComment: null,
    workspaceId: null,
    readAt: ago(60 * 70),
    createdAt: ago(60 * 80),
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
  },
] as const satisfies readonly Notification[];

const noop = () => undefined;

/** The bell and its popup over fixture rows: unread and read, a person's
 *  action and the system's, a failure and a pending approval. */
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
        onRead={noop}
        onRetry={noop}
        placement="toolbar"
        unreadCount={3}
      />
    </Popover>
  </section>
);
