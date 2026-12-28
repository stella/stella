import type { SafeId } from "@stll/api-contract";

import type { OutlookFeatureUnavailableReason } from "@/lib/office-requirements";

export type MailAddress = {
  email: string;
  name: string;
};

export type OutlookAttachment = {
  contentType: string | null;
  id: string;
  isInline: boolean;
  name: string;
  size: number | null;
};

/**
 * The item's attachments, when this host can list them: a draft needs
 * Mailbox 1.8. `read-failed`: the host has the API but the call failed.
 */
export type SnapshotAttachments =
  | { items: OutlookAttachment[]; status: "available" }
  | {
      reason: OutlookFeatureUnavailableReason | "read-failed";
      status: "unavailable";
    };

/**
 * Whether the item can be filed as one `.eml` that holds everything it
 * carries: `mailbox` files the stored MIME, `rebuilt` composes it from the
 * fields plus every attached file. Unavailable when an attached file could
 * not be included; filing then refuses rather than drop it.
 */
export type MessageFileSupport =
  | { source: "mailbox" | "rebuilt"; status: "available" }
  | {
      reason: OutlookFeatureUnavailableReason | "read-failed";
      status: "unavailable";
    };

export type MailSnapshot = {
  attachments: SnapshotAttachments;
  fileSupport: MessageFileSupport;
  bcc: MailAddress[];
  bodyHtml: string;
  bodyText: string;
  cc: MailAddress[];
  conversationId: string | null;
  /** What a text written here becomes: an answer, or an email of its own.
   *  A draft Outlook does not call a reply counts as an email. */
  draftKind: "email" | "reply";
  /** Subject and recipients in one text, to know a draft by. */
  fieldsKey: string;
  from: MailAddress | null;
  internetMessageId: string | null;
  itemInstanceKey: string;
  itemId: string | null;
  mode: "browser" | "compose" | "read";
  sentAt: string | null;
  subject: string;
  to: MailAddress[];
  userEmail: string | null;
};

export type AttachmentDownloadResult =
  | {
      attachmentId: string;
      file: File;
      type: "downloaded";
    }
  | {
      attachmentId: string;
      name: string;
      reason: string;
      type: "skipped";
    };

export type WorkspaceSummary = {
  clientName: string | null;
  color: string | null;
  id: SafeId<"workspace">;
  lastActivityAt: string | null;
  name: string;
  reference: string | null;
};

/** What to look at in a drafted text before sending it. */
export type DraftCheck =
  /** It names an attachment, and the message carries none. */
  | { type: "attachment" }
  /** The dates it names, as written. */
  | { dates: string[]; type: "dates" }
  /** Recipients outside the writer's own domain. */
  | { emails: string[]; type: "external" };
