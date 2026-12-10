import type { OutlookFeatureUnavailable } from "@/lib/office-requirements";
import type {
  MailSnapshot,
  MessageFileSupport,
  OutlookAttachment,
  SnapshotAttachments,
} from "@/types";

/** The attachments the host listed; none when it could not list them. */
export const listedAttachments = (
  snapshot: Pick<MailSnapshot, "attachments">,
): OutlookAttachment[] =>
  snapshot.attachments.status === "available" ? snapshot.attachments.items : [];

/**
 * Whether the item can be filed without leaving out an attached file.
 * The stored MIME (read mode, Mailbox 1.14) carries everything. Otherwise
 * the message is rebuilt, which needs the attachment list and, for every
 * attached file, its bytes (Mailbox 1.8). Inline images are part of the
 * body and the rebuilt message names them as left out, as before.
 */
export const resolveMessageFileSupport = ({
  attachmentContent,
  attachments,
  mode,
  storedMessage,
}: {
  /** Whether the host can read an attachment's bytes. */
  attachmentContent: { status: "available" } | OutlookFeatureUnavailable;
  attachments: SnapshotAttachments;
  mode: MailSnapshot["mode"];
  /** Whether the host can hand over the stored MIME. */
  storedMessage: boolean;
}): MessageFileSupport => {
  if (mode === "read" && storedMessage) {
    return { source: "mailbox", status: "available" };
  }
  if (attachments.status === "unavailable") {
    return { reason: attachments.reason, status: "unavailable" };
  }
  const hasAttachedFile = attachments.items.some(
    (attachment) => !attachment.isInline,
  );
  if (hasAttachedFile && attachmentContent.status === "unavailable") {
    return { reason: attachmentContent.reason, status: "unavailable" };
  }
  return { source: "rebuilt", status: "available" };
};
