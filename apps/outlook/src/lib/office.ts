import { TimeoutError, withTimeout } from "@stll/concurrency/with-timeout";

import {
  OUTLOOK_FEATURE_REQUIREMENTS,
  type OutlookFeature,
  type OutlookFeatureUnavailable,
  type OutlookFeatureUnavailableReason,
} from "@/lib/office-requirements";
import { OutlookError } from "@/lib/outlook-error";

export type OfficeRuntime = typeof Office;
export type OfficeItem = Partial<NonNullable<Office.Mailbox["item"]>>;
export type OfficeAsyncCallback<T> = (result: Office.AsyncResult<T>) => void;

export type OfficeAttachmentMetadata = {
  contentType?: string;
  id: string;
  isInline: boolean;
  name: string;
  size?: number;
};

/** A host feature: a reader for it, or why this host cannot provide it. */
type OfficeCapability<Read> =
  { read: Read; status: "available" } | OutlookFeatureUnavailable;

type OfficeAttachmentContent = {
  content: string;
  format: string;
};

export type OfficeAttachmentCapabilities = {
  content: OfficeCapability<
    (attachmentId: string) => Promise<OfficeAttachmentContent>
  >;
  list: OfficeCapability<() => Promise<OfficeAttachmentMetadata[]>>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isOfficeRuntime = (value: unknown): value is OfficeRuntime =>
  isRecord(value) &&
  typeof value["onReady"] === "function" &&
  isRecord(value["context"]);

export const getOfficeRuntime = (): OfficeRuntime | null => {
  const value: unknown = Reflect.get(globalThis, "Office");
  return isOfficeRuntime(value) ? value : null;
};

export const getCurrentOfficeItem = (): OfficeItem | null =>
  getOfficeRuntime()?.context.mailbox.item ?? null;

export const getOfficeDisplayLanguage = (): string | undefined =>
  getOfficeRuntime()?.context.displayLanguage;

export const isOfficeDialogApi = (value: unknown): value is Office.UI =>
  isRecord(value) && typeof value["displayDialogAsync"] === "function";

/** How long Outlook may take for the fields and text of a message. */
const OUTLOOK_ANSWER_TIMEOUT_MS = 10_000;
/** How long it may take for a whole message or an attached file. */
const OUTLOOK_FILE_TIMEOUT_MS = 60_000;

/** One Office call. A call Outlook leaves open fails as `unanswered`, so no
 *  button waits for it for ever. */
export const fromOfficeAsync = async <T>(
  invoke: (callback: OfficeAsyncCallback<T>) => void,
  timeoutMs: number = OUTLOOK_ANSWER_TIMEOUT_MS,
): Promise<T> => {
  const office = getOfficeRuntime();
  if (!office) {
    throw new OutlookError({
      message: "The Office runtime is unavailable.",
    });
  }

  const answer = new Promise<T>((resolve, reject) => {
    invoke((result) => {
      if (result.status === office.AsyncResultStatus.Succeeded) {
        resolve(result.value);
        return;
      }

      reject(
        new OutlookError({
          message: result.error.message || "Office request failed.",
        }),
      );
    });
  });
  try {
    return await withTimeout(async () => await answer, {
      label: "Office call",
      timeoutMs,
    });
  } catch (error) {
    throw error instanceof TimeoutError
      ? new OutlookError({
          cause: error,
          code: "unanswered",
          message: "Outlook did not answer.",
        })
      : error;
  }
};

export const isOfficeAsyncValue = <T>(
  value: unknown,
): value is { getAsync: (callback: OfficeAsyncCallback<T>) => void } =>
  isRecord(value) && typeof value["getAsync"] === "function";

type SupportsOfficeRequirementOptions = {
  name: string;
  requirements: unknown;
  version: string;
};

/**
 * Whether the host reports a requirement set. A missing or throwing
 * `isSetSupported` counts as unsupported. Callers ask through
 * `supportsOutlookFeature`, which names the set for each feature.
 */
export const supportsOfficeRequirement = ({
  name,
  requirements,
  version,
}: SupportsOfficeRequirementOptions): boolean => {
  if (!isRecord(requirements)) {
    return false;
  }
  const isSetSupported = requirements["isSetSupported"];
  if (typeof isSetSupported !== "function") {
    return false;
  }
  try {
    return isSetSupported.call(requirements, name, version) === true;
  } catch {
    return false;
  }
};

/** Whether this host supports the requirement set `feature` needs. */
export const supportsOutlookFeature = (
  feature: OutlookFeature,
  office: OfficeRuntime | null = getOfficeRuntime(),
): boolean =>
  office !== null &&
  supportsOfficeRequirement({
    ...OUTLOOK_FEATURE_REQUIREMENTS[feature],
    requirements: office.context.requirements,
  });

const unavailable = (
  reason: OutlookFeatureUnavailableReason,
): OutlookFeatureUnavailable => ({ reason, status: "unavailable" });

/**
 * The method `feature` calls, when the host supports the feature's
 * requirement set and the method exists. Both are checked: office.js
 * defines the methods on every host, and a host may report a set and still
 * lack one of its methods in this session.
 */
const featureMethod = <Method extends (...args: never[]) => unknown>({
  feature,
  method,
  office,
}: {
  feature: OutlookFeature;
  method: Method | undefined;
  office: OfficeRuntime | null;
}): { method: Method; status: "available" } | OutlookFeatureUnavailable => {
  if (!supportsOutlookFeature(feature, office)) {
    return unavailable("requirement-unsupported");
  }
  if (typeof method !== "function") {
    return unavailable("api-unavailable");
  }
  return { method, status: "available" };
};

type OfficeAttachmentDetails =
  | Pick<
      Office.AttachmentDetails,
      "contentType" | "id" | "isInline" | "name" | "size"
    >
  | Pick<Office.AttachmentDetailsCompose, "id" | "isInline" | "name" | "size">;

export const toOfficeAttachmentMetadata = (
  attachment: OfficeAttachmentDetails,
): OfficeAttachmentMetadata => {
  const metadata = {
    id: attachment.id,
    isInline: attachment.isInline,
    name: attachment.name,
    size: attachment.size,
  };
  if (!("contentType" in attachment)) {
    return metadata;
  }

  const contentType: unknown = Reflect.get(attachment, "contentType");
  return typeof contentType === "string"
    ? { ...metadata, contentType }
    : metadata;
};

/**
 * How this host lists and reads the item's attachments. A read item lists
 * them on `item.attachments` (Mailbox 1.1); a draft needs
 * `getAttachmentsAsync` (Mailbox 1.8). Their bytes need
 * `getAttachmentContentAsync` (Mailbox 1.8) in both modes.
 */
export const getOfficeAttachmentCapabilities = (
  item: OfficeItem,
): OfficeAttachmentCapabilities => {
  const office = getOfficeRuntime();
  const attachmentList = item.attachments;

  let list: OfficeAttachmentCapabilities["list"];
  if (Array.isArray(attachmentList)) {
    list = {
      read: async () =>
        await Promise.resolve(attachmentList.map(toOfficeAttachmentMetadata)),
      status: "available",
    };
  } else {
    const getAttachments = featureMethod({
      feature: "composeAttachmentList",
      method: item.getAttachmentsAsync,
      office,
    });
    list =
      getAttachments.status === "available"
        ? {
            read: async () =>
              (
                await fromOfficeAsync<Office.AttachmentDetailsCompose[]>(
                  (callback) => getAttachments.method.call(item, callback),
                )
              ).map(toOfficeAttachmentMetadata),
            status: "available",
          }
        : getAttachments;
  }

  const getContent = featureMethod({
    feature: "attachmentContent",
    method: item.getAttachmentContentAsync,
    office,
  });
  const content: OfficeAttachmentCapabilities["content"] =
    getContent.status === "available"
      ? {
          read: async (attachmentId) =>
            await fromOfficeAsync<Office.AttachmentContent>(
              (callback) =>
                getContent.method.call(item, attachmentId, callback),
              OUTLOOK_FILE_TIMEOUT_MS,
            ),
          status: "available",
        }
      : getContent;

  return { content, list };
};

/**
 * The item exactly as the mailbox stores it, as base64 MIME
 * (`getAsFileAsync`, Mailbox 1.14). Read items only.
 */
export const getStoredMessageCapability = (
  item: OfficeItem,
): OfficeCapability<() => Promise<string>> => {
  const getAsFile = featureMethod({
    feature: "storedMessage",
    method: item.getAsFileAsync,
    office: getOfficeRuntime(),
  });
  if (getAsFile.status === "unavailable") {
    return getAsFile;
  }
  return {
    read: async () =>
      await fromOfficeAsync<string>(
        (callback) => getAsFile.method.call(item, callback),
        OUTLOOK_FILE_TIMEOUT_MS,
      ),
    status: "available",
  };
};

/**
 * How a draft was started (`getComposeTypeAsync`, Mailbox 1.10), in
 * Outlook's own word: `newMail`, `reply` or `forward`. Null where this host
 * does not say.
 */
export const readComposeType = async (item: OfficeItem): Promise<unknown> => {
  const getComposeType = featureMethod({
    feature: "composeType",
    method: item.getComposeTypeAsync,
    office: getOfficeRuntime(),
  });
  if (getComposeType.status === "unavailable") {
    return null;
  }
  const value = await fromOfficeAsync<unknown>((callback) =>
    getComposeType.method.call(item, callback),
  );
  return isRecord(value) ? value["composeType"] : null;
};

export const attachmentCapabilityError = (
  capability: OutlookFeatureUnavailable,
): OutlookError =>
  capability.reason === "requirement-unsupported"
    ? new OutlookError({
        code: "attachment-requirement-unsupported",
        message:
          "This Outlook host does not support the required attachment API.",
      })
    : new OutlookError({
        code: "attachment-read-unavailable",
        message: "The Outlook attachment API is unavailable in this session.",
      });

/**
 * Compose edits Outlook can report to the pane: recipients (Mailbox 1.7)
 * and attachments (Mailbox 1.8). Only the events this host supports.
 */
export const supportedComposeFieldEvents = (
  office: OfficeRuntime,
): Office.EventType[] => {
  const events = [
    {
      event: office.EventType.RecipientsChanged,
      feature: "recipientsChangedEvent",
    },
    {
      event: office.EventType.AttachmentsChanged,
      feature: "attachmentsChangedEvent",
    },
  ] as const satisfies readonly {
    event: Office.EventType;
    feature: OutlookFeature;
  }[];
  return events.flatMap(({ event, feature }) =>
    supportsOutlookFeature(feature, office) ? [event] : [],
  );
};

/**
 * Whether this host can run the add-in's sign-in dialog: the dialog API and
 * DialogOrigin 1.1, which reports the sender's origin and lets the callback
 * page name its target origin. `outside-office` outside an Office host.
 */
export const getSignInDialogCapability = ():
  | { office: OfficeRuntime; status: "available"; ui: Office.UI }
  | { reason: "outside-office"; status: "unavailable" }
  | OutlookFeatureUnavailable => {
  const office = getOfficeRuntime();
  if (!office) {
    return { reason: "outside-office", status: "unavailable" };
  }
  if (!supportsOutlookFeature("signInDialog", office)) {
    return unavailable("requirement-unsupported");
  }
  const ui: unknown = office.context.ui;
  if (!isOfficeDialogApi(ui)) {
    return unavailable("api-unavailable");
  }
  return { office, status: "available", ui };
};

export const waitForOffice = async (): Promise<void> => {
  const office = getOfficeRuntime();
  if (!office) {
    return;
  }
  await office.onReady();
};

/**
 * Calls `subscriber` when a pinned pane moves to another item
 * (`ItemChanged`, Mailbox 1.5). A host without the handler API keeps the
 * pane on its item until it is reopened.
 */
export const subscribeMailboxItemChanges = (
  subscriber: () => void,
): (() => void) => {
  const office = getOfficeRuntime();
  const mailbox = office?.context.mailbox;
  if (
    !office ||
    typeof mailbox?.addHandlerAsync !== "function" ||
    typeof mailbox.removeHandlerAsync !== "function"
  ) {
    return () => undefined;
  }

  const handler = () => subscriber();
  mailbox.addHandlerAsync(office.EventType.ItemChanged, handler);

  return () => {
    mailbox.removeHandlerAsync(office.EventType.ItemChanged);
  };
};
