import { panic } from "better-result";

import { documentCommentKey } from "@stll/api-contract/document-comment";
import { NOTIFICATION_ENTITY_TYPE } from "@stll/api-contract/notifications";
import type {
  DocumentCommentRef,
  NotificationEntityType,
} from "@stll/api-contract/notifications";

/** What a notification points at, as its row stores it, and a document's file. */
export type NotificationDestination = {
  workspaceId: string | null;
  entityType: NotificationEntityType | null;
  entityId: string | null;
  /** The comment it tells of, which a chat opens at. */
  commentId: string | null;
  /**
   * The current file of the document pointed at, which the row leaves out;
   * null for other targets.
   */
  documentFieldId: string | null;
  /** The comment pointed at in the document, if the notification is of one. */
  documentComment: DocumentCommentRef | null;
};

const segment = (value: string) => encodeURIComponent(value);

/** The matter route's view segment that names no view: its default one. */
const DEFAULT_VIEW_SEGMENT = "all";

/**
 * The web path a notification opens: where its row in the inbox opens, as far
 * as a URL can say it (the inspector a task opens in has none, and a document
 * opens on its own page). Null when the destination is incomplete: every target
 * but a chat and an item of the Inbox lives under its matter, and a document
 * page shows one file. A notification that points at nothing opens stella.
 */
export const notificationAppPath = ({
  commentId,
  documentComment,
  documentFieldId,
  entityId,
  entityType,
  workspaceId,
}: NotificationDestination): string | null => {
  if (entityType === null || entityId === null) {
    return "/";
  }
  if (entityType === NOTIFICATION_ENTITY_TYPE.CHAT_THREAD) {
    const chat =
      workspaceId === null
        ? `/chat/${segment(entityId)}`
        : `/chat/workspaces/${segment(workspaceId)}/${segment(entityId)}`;
    return commentId === null ? chat : `${chat}?comment=${segment(commentId)}`;
  }
  if (entityType === NOTIFICATION_ENTITY_TYPE.SIGNAL) {
    return "/inbox";
  }
  if (workspaceId === null) {
    return null;
  }
  const matter = `/workspaces/${segment(workspaceId)}`;
  switch (entityType) {
    // Without a field the document page redirects to the matter.
    case NOTIFICATION_ENTITY_TYPE.DOCUMENT:
      return documentFieldId === null
        ? null
        : `${matter}/${DEFAULT_VIEW_SEGMENT}/document?entity=${segment(entityId)}&field=${segment(documentFieldId)}${documentComment === null ? "" : `&comment=${segment(documentCommentKey(documentComment))}`}`;
    // A mention on a list item opens Lists, the surface the comment sits on.
    case NOTIFICATION_ENTITY_TYPE.ENTITY:
      return `${matter}/lists`;
    case NOTIFICATION_ENTITY_TYPE.RECOVERY_DRAFT:
      return `${matter}/saved-drafts`;
    case NOTIFICATION_ENTITY_TYPE.REPORT_EXPORT:
      return `${matter}/reports/${segment(entityId)}`;
    // The list of refused mail sits in a view, whose id the row leaves out.
    case NOTIFICATION_ENTITY_TYPE.CORRESPONDENCE_DROP:
    case NOTIFICATION_ENTITY_TYPE.TASK:
      return matter;
    default:
      entityType satisfies never;
      return panic("Unknown notification entity type", { entityType });
  }
};
