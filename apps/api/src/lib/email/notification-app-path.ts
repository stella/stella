import { panic } from "better-result";

import { NOTIFICATION_ENTITY_TYPE } from "@stll/api-contract/notifications";
import type { NotificationEntityType } from "@stll/api-contract/notifications";

/** What a notification points at, as its row stores it. */
export type NotificationPointer = {
  workspaceId: string | null;
  entityType: NotificationEntityType | null;
  entityId: string | null;
};

const segment = (value: string) => encodeURIComponent(value);

/**
 * The web path a notification opens, the same place its row in the inbox
 * opens. Null when the pointer is incomplete: every target but a chat lives
 * under its matter. A notification that points at nothing opens stella.
 */
export const notificationAppPath = ({
  entityId,
  entityType,
  workspaceId,
}: NotificationPointer): string | null => {
  if (entityType === null || entityId === null) {
    return "/";
  }
  if (entityType === NOTIFICATION_ENTITY_TYPE.CHAT_THREAD) {
    return workspaceId === null
      ? `/chat/${segment(entityId)}`
      : `/chat/workspaces/${segment(workspaceId)}/${segment(entityId)}`;
  }
  if (workspaceId === null) {
    return null;
  }
  const matter = `/workspaces/${segment(workspaceId)}`;
  switch (entityType) {
    // A comment mention lives on Lists, the surface the comment sits on.
    case NOTIFICATION_ENTITY_TYPE.ENTITY:
      return `${matter}/lists`;
    case NOTIFICATION_ENTITY_TYPE.REPORT_EXPORT:
      return `${matter}/reports/${segment(entityId)}`;
    case NOTIFICATION_ENTITY_TYPE.TASK:
      return matter;
    case NOTIFICATION_ENTITY_TYPE.FLOW_RUN:
      return `${matter}/workflows?run=${segment(entityId)}`;
    default:
      entityType satisfies never;
      return panic("Unknown notification entity type", { entityType });
  }
};
