import { Result } from "better-result";

import { copyToClipboard } from "@stll/clipboard";
import { Temporal } from "@stll/time";

import { env } from "@/env";
import { resolveMessageFileSupport } from "@/lib/mail-snapshot";
import {
  attachmentCapabilityError,
  fromOfficeAsync,
  getCurrentOfficeItem,
  getOfficeAttachmentCapabilities,
  getOfficeRuntime,
  getStoredMessageCapability,
  isOfficeAsyncValue,
  subscribeMailboxItemChanges as subscribeOfficeMailboxItemChanges,
  supportedComposeFieldEvents,
  supportsOutlookFeature,
  waitForOffice as waitForOfficeRuntime,
} from "@/lib/office";
import type {
  OfficeAsyncCallback,
  OfficeAttachmentCapabilities,
  OfficeItem,
} from "@/lib/office";
import { OutlookError } from "@/lib/outlook-error";
import type {
  AttachmentDownloadResult,
  MailAddress,
  MailSnapshot,
  OutlookAttachment,
  SnapshotAttachments,
} from "@/types";

const readMaybeAsync = async <T>(
  value:
    T | { getAsync: (callback: OfficeAsyncCallback<T>) => void } | undefined,
  fallback: T,
): Promise<T> => {
  if (value === undefined) {
    return fallback;
  }

  if (isOfficeAsyncValue<T>(value)) {
    return await fromOfficeAsync((callback) => value.getAsync(callback));
  }

  return value;
};

const normalizeAddress = (
  address: Office.EmailAddressDetails | undefined,
): MailAddress | null => {
  if (!address?.emailAddress) {
    return null;
  }

  return {
    email: address.emailAddress,
    name: address.displayName,
  };
};

const normalizeAddresses = (
  addresses: Office.EmailAddressDetails[],
): MailAddress[] => {
  const normalized: MailAddress[] = [];
  for (const address of addresses) {
    const item = normalizeAddress(address);
    if (item) {
      normalized.push(item);
    }
  }
  return normalized;
};

const readAddressList = async (
  value: Office.EmailAddressDetails[] | Office.MessageCompose["to"] | undefined,
): Promise<MailAddress[]> =>
  normalizeAddresses(
    await readMaybeAsync<Office.EmailAddressDetails[]>(value, []),
  );

const readBody = async (
  item: OfficeItem,
): Promise<{ bodyHtml: string; bodyText: string }> => {
  if (!item.body) {
    return { bodyHtml: "", bodyText: "" };
  }
  const body = item.body;

  const [bodyText, bodyHtml] = await Promise.all([
    fromOfficeAsync<string>((callback) => body.getAsync("text", callback)),
    fromOfficeAsync<string>((callback) => body.getAsync("html", callback)),
  ]);

  return {
    bodyHtml,
    bodyText,
  };
};

const normalizeAttachment = (attachment: {
  contentType?: string;
  id: string;
  isInline: boolean;
  name: string;
  size?: number;
}): OutlookAttachment => ({
  contentType: attachment.contentType ?? null,
  id: attachment.id,
  isInline: attachment.isInline,
  name: attachment.name,
  size: attachment.size ?? null,
});

/**
 * The item's attachments, or why they are unknown. Never throws: a host
 * that cannot list them (a draft before Mailbox 1.8) still summarizes and
 * drafts; filing reads `fileSupport` and refuses instead.
 */
const readAttachments = async (
  capability: OfficeAttachmentCapabilities["list"],
): Promise<SnapshotAttachments> => {
  if (capability.status === "unavailable") {
    return capability;
  }
  try {
    return {
      items: (await capability.read()).map(normalizeAttachment),
      status: "available",
    };
  } catch {
    return { reason: "read-failed", status: "unavailable" };
  }
};

const getMode = (item: OfficeItem): MailSnapshot["mode"] => {
  if (isOfficeAsyncValue(item.subject)) {
    return "compose";
  }
  return "read";
};

const toIsoString = (value: Date | undefined): string | null => {
  if (!value) {
    return null;
  }
  return Number.isNaN(value.getTime()) ? null : value.toISOString();
};

export const waitForOffice = async (): Promise<void> => {
  await waitForOfficeRuntime();
};

export const subscribeMailboxItemChanges = (
  subscriber: () => void,
): (() => void) => subscribeOfficeMailboxItemChanges(subscriber);

/**
 * Calls `subscriber` when the user changes the recipients (Mailbox 1.7) or
 * attachments (Mailbox 1.8) of the message being composed. Checks on a
 * draft read these, so a recipient or file added after the pane loaded must
 * reach them. Read items, and hosts without the events, never call it.
 */
export const subscribeComposeFieldChanges = (
  subscriber: () => void,
): (() => void) => {
  const office = getOfficeRuntime();
  const item = getCurrentOfficeItem();
  const addHandler = item?.addHandlerAsync;
  const removeHandler = item?.removeHandlerAsync;
  if (
    !office ||
    !item ||
    getMode(item) !== "compose" ||
    typeof addHandler !== "function" ||
    typeof removeHandler !== "function"
  ) {
    return () => undefined;
  }
  const eventTypes = supportedComposeFieldEvents(office);
  for (const eventType of eventTypes) {
    addHandler.call(item, eventType, () => subscriber());
  }
  return () => {
    for (const eventType of eventTypes) {
      removeHandler.call(item, eventType);
    }
  };
};

/** The id Outlook gives the selected message; a new draft has none. */
export const selectedItemId = (): string | null =>
  getCurrentOfficeItem()?.itemId ?? null;

/** Whether two ids name different things; an id Outlook has not given yet
 *  settles nothing. */
const idsDiffer = (
  selected: string | null | undefined,
  shown: string | null,
): boolean => !!selected && shown !== null && selected !== shown;

type MessageFields = Pick<MailSnapshot, "bcc" | "cc" | "subject" | "to">;

const readMessageFields = async (item: OfficeItem): Promise<MessageFields> => {
  const [subject, to, cc, bcc] = await Promise.all([
    readMaybeAsync(item.subject, item.normalizedSubject ?? ""),
    readAddressList(item.to),
    readAddressList(item.cc),
    readAddressList(item.bcc),
  ]);
  return { bcc, cc, subject: subject.trim() || "(No subject)", to };
};

/** What the fields say, without the names Outlook looks up for addresses. */
const fieldsKey = ({ bcc, cc, subject, to }: MessageFields): string =>
  JSON.stringify([
    subject,
    ...[to, cc, bcc].map((recipients) => recipients.map(({ email }) => email)),
  ]);

/**
 * How the message Outlook has selected compares with one the pane shows.
 * - `edited`: a draft whose subject or recipients are no longer those shown,
 *   by its author's hand or because it is another draft.
 * - `other`: another message, or none.
 */
export type SelectedMessage = "edited" | "other" | "same";

/**
 * Compares the selected message with `snapshot`. A pinned pane hears of a
 * switch only through `ItemChanged`, which arrives after the mailbox already
 * points at the next message. A draft has no item id, and Office does not say
 * whether a switch replaces the item object, so a draft is known by its
 * fields: two with the same subject and recipients are told apart by the
 * event alone.
 */
export const compareSelectedMessage = async (
  snapshot: MessageFields &
    Pick<MailSnapshot, "conversationId" | "itemId" | "mode">,
): Promise<SelectedMessage> => {
  if (snapshot.mode === "browser") {
    // The sample email of the browser preview; no Outlook to select in.
    return "same";
  }
  const item = getCurrentOfficeItem();
  if (
    !item ||
    getMode(item) !== snapshot.mode ||
    idsDiffer(item.itemId, snapshot.itemId) ||
    idsDiffer(item.conversationId, snapshot.conversationId)
  ) {
    return "other";
  }
  if (item.itemId && snapshot.itemId !== null) {
    return "same";
  }
  const fields = await readMessageFields(item);
  return fieldsKey(fields) === fieldsKey(snapshot) ? "same" : "edited";
};

export const loadMailSnapshot = async (
  itemInstanceKey: string,
): Promise<MailSnapshot> => {
  const office = getOfficeRuntime();
  if (!office) {
    if (env.buildEnvironment === "dev") {
      return createBrowserSampleSnapshot(itemInstanceKey);
    }
    throw new OutlookError({
      message:
        "The Outlook runtime is unavailable. Reopen the stella add-in from Outlook.",
    });
  }

  const item = getCurrentOfficeItem();
  if (!item) {
    throw new OutlookError({
      message: "No Outlook message is selected.",
    });
  }

  const mode = getMode(item);
  const attachmentCapabilities = getOfficeAttachmentCapabilities(item);

  // A draft's sender is readable from Mailbox 1.7; office.js defines
  // `from.getAsync` on older hosts too, where the call would fail.
  const canReadFrom =
    mode === "read" || supportsOutlookFeature("composeFrom", office);
  const from = canReadFrom
    ? normalizeAddress(
        await readMaybeAsync<Office.EmailAddressDetails | undefined>(
          item.from,
          undefined,
        ),
      )
    : null;
  const [fields, body, attachments] = await Promise.all([
    readMessageFields(item),
    readBody(item),
    readAttachments(attachmentCapabilities.list),
  ]);

  return {
    ...fields,
    attachments,
    fileSupport: resolveMessageFileSupport({
      attachmentContent: attachmentCapabilities.content,
      attachments,
      mode,
      storedMessage: getStoredMessageCapability(item).status === "available",
    }),
    bodyHtml: body.bodyHtml,
    bodyText: body.bodyText,
    conversationId: item.conversationId ?? null,
    from,
    internetMessageId: item.internetMessageId ?? null,
    itemInstanceKey,
    itemId: item.itemId ?? null,
    mode,
    sentAt: toIsoString(item.dateTimeCreated ?? item.dateTimeModified),
    userEmail: office.context.mailbox.userProfile.emailAddress,
  };
};

const base64ToBytes = (base64: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.codePointAt(index) ?? 0;
  }
  return bytes;
};

/**
 * The selected message exactly as the mailbox stores it, headers,
 * attachments and inline images included (Mailbox 1.14, read mode). Null
 * when this host or item cannot provide it, so the caller rebuilds the
 * message from its fields instead.
 */
export const readCurrentMessageMime =
  async (): Promise<Uint8Array<ArrayBuffer> | null> => {
    const item = getCurrentOfficeItem();
    if (!item || getMode(item) !== "read") {
      return null;
    }
    const capability = getStoredMessageCapability(item);
    if (capability.status === "unavailable") {
      return null;
    }
    return base64ToBytes(await capability.read());
  };

const base64ToFile = ({
  base64,
  contentType,
  name,
}: {
  base64: string;
  contentType: string;
  name: string;
}): File => new File([base64ToBytes(base64)], name, { type: contentType });

export const downloadAttachment = async (
  attachment: OutlookAttachment,
): Promise<AttachmentDownloadResult> => {
  if (attachment.isInline) {
    return {
      attachmentId: attachment.id,
      reason: `${attachment.name}: inline attachment skipped`,
      type: "skipped",
    };
  }

  const item = getCurrentOfficeItem();
  if (!item) {
    throw new OutlookError({
      code: "attachment-read-unavailable",
      message: "No Outlook message is selected for attachment download.",
    });
  }

  const capability = getOfficeAttachmentCapabilities(item).content;
  if (capability.status === "unavailable") {
    throw attachmentCapabilityError(capability);
  }

  let content: { content: string; format: string };
  try {
    content = await capability.read(attachment.id);
  } catch (error) {
    throw new OutlookError({
      cause: error,
      code: "attachment-read-unavailable",
      message: `${attachment.name}: Outlook could not read this attachment.`,
    });
  }

  if (content.format !== "base64") {
    throw new OutlookError({
      code: "attachment-read-unavailable",
      message: `${attachment.name}: Outlook returned an unsupported attachment format.`,
    });
  }

  return {
    attachmentId: attachment.id,
    file: base64ToFile({
      base64: content.content,
      contentType: attachment.contentType ?? "application/octet-stream",
      name: attachment.name,
    }),
    type: "downloaded",
  };
};

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const textToHtml = (value: string): string =>
  value
    .split("\n")
    .map((line) => `<p>${escapeHtml(line) || "&nbsp;"}</p>`)
    .join("");

export type DraftPlacement = "clipboard" | "composeBody" | "replyForm";

/**
 * The draft on the clipboard. A rejected write throws the clipboard's own
 * error, which the caller shows as the placement's failure.
 */
const copyDraft = async (draft: string): Promise<"clipboard"> => {
  const copied = await copyToClipboard(draft);
  if (Result.isError(copied)) {
    throw copied.error.cause;
  }
  return "clipboard";
};

export const placeDraft = async (draft: string): Promise<DraftPlacement> => {
  const item = getCurrentOfficeItem();
  if (!item) {
    return await copyDraft(draft);
  }

  const body = item.body;
  if (
    body &&
    typeof body.prependAsync === "function" &&
    getMode(item) === "compose"
  ) {
    await fromOfficeAsync((callback) =>
      body.prependAsync(draft, { coercionType: "text" }, callback),
    );
    return "composeBody";
  }

  if (typeof item.displayReplyForm === "function") {
    item.displayReplyForm({ htmlBody: textToHtml(draft) });
    return "replyForm";
  }

  return await copyDraft(draft);
};

const createBrowserSampleSnapshot = (
  itemInstanceKey: string,
): MailSnapshot => ({
  attachments: {
    items: [
      {
        contentType: "application/pdf",
        id: "sample-attachment",
        isInline: false,
        name: "draft-share-purchase-agreement.pdf",
        size: 348_200,
      },
    ],
    status: "available",
  },
  bcc: [],
  bodyHtml:
    "<p>Hi team,</p><p>Please review the attached draft before Friday.</p>",
  bodyText:
    "Hi team,\n\nPlease review the attached draft SPA before Friday. Are we comfortable with the warranty cap and the disclosure schedule language?\n\nBest,\nClient",
  cc: [],
  conversationId: "sample-conversation",
  fileSupport: { source: "rebuilt", status: "available" },
  from: { email: "client@example.com", name: "Client" },
  internetMessageId: "<sample-message@example.com>",
  itemInstanceKey,
  itemId: "sample-item",
  mode: "browser",
  sentAt: Temporal.Now.instant().toString(),
  subject: "SPA review before Friday",
  to: [{ email: "lawyer@example.test", name: "Lawyer" }],
  userEmail: "lawyer@example.test",
});
