import { EML_MIME_TYPE } from "@stll/api-contract/mime-types";
import { mapWithConcurrency } from "@stll/concurrency";

import { buildEmlFile, emlFileName } from "@/lib/eml";
import { listedAttachments } from "@/lib/mail-snapshot";
import { OutlookError } from "@/lib/outlook-error";
import { downloadAttachment, readCurrentMessageMime } from "@/outlook";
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
  /** Attachments a rebuilt message could not include, by reason. */
  readonly skippedAttachments: readonly string[];
  /** `mailbox`: the stored MIME; `rebuilt`: composed from the item's fields. */
  readonly source: "mailbox" | "rebuilt";
};

type MessageFileDependencies = {
  readonly downloadAttachment: (
    attachment: OutlookAttachment,
  ) => Promise<AttachmentDownloadResult>;
  readonly readMime: () => Promise<Uint8Array<ArrayBuffer> | null>;
};

const defaultDependencies: MessageFileDependencies = {
  downloadAttachment,
  readMime: readCurrentMessageMime,
};

/** The selected message as one `.eml` file for filing. */
export const readMessageFile = async (
  snapshot: MailSnapshot,
  overrides: Partial<MessageFileDependencies> = {},
): Promise<MessageFile> => {
  const dependencies = { ...defaultDependencies, ...overrides };
  if (snapshot.fileSupport.status === "unavailable") {
    throw messageFileUnsupportedError(snapshot.fileSupport.reason);
  }
  const attachedFiles = listedAttachments(snapshot).filter(
    (attachment) => !attachment.isInline,
  ).length;
  const name = emlFileName(snapshot.subject);
  const mime = await dependencies.readMime();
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
    operation: dependencies.downloadAttachment,
  });
  return {
    attachedFiles,
    file: await buildEmlFile({ attachments, snapshot }),
    skippedAttachments: attachments.flatMap((attachment) =>
      attachment.type === "skipped" ? [attachment.reason] : [],
    ),
    source: "rebuilt",
  };
};
