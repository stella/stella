import { EML_MIME_TYPE } from "@stll/api-contract/mime-types";
import { mapWithConcurrency } from "@stll/concurrency";

import { buildEmlFile, emlFileName } from "@/lib/eml";
import { listedAttachments } from "@/lib/mail-snapshot";
import type { OfficeItem } from "@/lib/office";
import { OutlookError } from "@/lib/outlook-error";
import { downloadAttachment, readMessageMime } from "@/outlook";
import type {
  AttachmentDownloadResult,
  MailSnapshot,
  MessageFileSupport,
  OutlookAttachment,
} from "@/types";

const messageFileUnsupportedError = (
  reason: Extract<MessageFileSupport, { status: "unavailable" }>["reason"],
): OutlookError =>
  new OutlookError({
    code:
      reason === "requirement-unsupported"
        ? "attachment-requirement-unsupported"
        : "attachment-read-unavailable",
    message: "Outlook cannot provide every attachment of this message.",
  });

const ATTACHMENT_DOWNLOAD_CONCURRENCY = 4;

export type MessageFile = {
  /** Files attached to the message; an inline image is part of its text. */
  readonly attachedFiles: number;
  readonly file: File;
  /** The names of the pictures in the text a rebuilt message leaves out. */
  readonly skippedAttachments: readonly string[];
  /** `mailbox`: the stored MIME; `rebuilt`: composed from the item's fields. */
  readonly source: "mailbox" | "rebuilt";
};

/** Where the message's own bytes and its attached files come from. */
type MessageFileSource = {
  readonly downloadAttachment: (
    attachment: OutlookAttachment,
  ) => Promise<AttachmentDownloadResult>;
  readonly readMime: () => Promise<Uint8Array<ArrayBuffer> | null>;
};

/** Reads from one Outlook item, whichever is selected meanwhile. */
export const outlookFileSource = (
  item: OfficeItem | null,
): MessageFileSource => ({
  downloadAttachment: async (attachment) =>
    await downloadAttachment(attachment, item),
  readMime: async () => await readMessageMime(item),
});

/** The message as one `.eml` file for filing. */
export const readMessageFile = async (
  snapshot: MailSnapshot,
  source: MessageFileSource,
): Promise<MessageFile> => {
  if (snapshot.fileSupport.status === "unavailable") {
    throw messageFileUnsupportedError(snapshot.fileSupport.reason);
  }
  const attachedFiles = listedAttachments(snapshot).filter(
    (attachment) => !attachment.isInline,
  ).length;
  const name = emlFileName(snapshot.subject);
  const mime = await source.readMime();
  if (mime !== null) {
    return {
      attachedFiles,
      file: new File([mime], name, { type: EML_MIME_TYPE }),
      skippedAttachments: [],
      source: "mailbox",
    };
  }
  const attachments = await mapWithConcurrency({
    items: listedAttachments(snapshot),
    limit: ATTACHMENT_DOWNLOAD_CONCURRENCY,
    operation: source.downloadAttachment,
  });
  return {
    attachedFiles,
    file: await buildEmlFile({ attachments, snapshot }),
    skippedAttachments: attachments.flatMap((attachment) =>
      attachment.type === "skipped" ? [attachment.name] : [],
    ),
    source: "rebuilt",
  };
};
