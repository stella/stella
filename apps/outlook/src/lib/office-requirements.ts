/**
 * The Outlook API floor the add-in installs on, and every feature it uses
 * above that floor. The manifest renders its `Mailbox` minimum from
 * `OUTLOOK_MAILBOX_FLOOR`, so Outlook offers the add-in wherever the floor
 * holds, including mailboxes on Exchange Server 2016, 2019 and Subscription
 * Edition (Mailbox 1.5 at most). Each feature below is checked at runtime
 * through `supportsOutlookFeature` (lib/office.ts) together with a check
 * that the method exists; a host without it gets a typed "unavailable"
 * state instead of a call it cannot answer. The full API map is in the
 * package README ("On-premises Exchange").
 *
 * Kept free of imports so the manifest renderer can read it.
 */
export const OUTLOOK_MAILBOX_FLOOR = "1.5";

type OfficeRequirement = {
  readonly name: "DialogOrigin" | "Mailbox";
  readonly version: string;
};

export const OUTLOOK_FEATURE_REQUIREMENTS = {
  /** `item.getAttachmentContentAsync`: an attachment's bytes. */
  attachmentContent: { name: "Mailbox", version: "1.8" },
  /** `Office.EventType.AttachmentsChanged` on a draft. */
  attachmentsChangedEvent: { name: "Mailbox", version: "1.8" },
  /** `item.getAttachmentsAsync`: the attachments of a draft. */
  composeAttachmentList: { name: "Mailbox", version: "1.8" },
  /** `item.from.getAsync`: the sender of a draft. */
  composeFrom: { name: "Mailbox", version: "1.7" },
  /** `item.getComposeTypeAsync`: whether a draft is a reply. */
  composeType: { name: "Mailbox", version: "1.10" },
  /** `context.officeTheme` and `Office.EventType.OfficeThemeChanged`. */
  officeTheme: { name: "Mailbox", version: "1.14" },
  /** `Office.EventType.RecipientsChanged` on a draft. */
  recipientsChangedEvent: { name: "Mailbox", version: "1.7" },
  /** `messageParent` with `targetOrigin` and the sender's origin. */
  signInDialog: { name: "DialogOrigin", version: "1.1" },
  /** `item.getAsFileAsync`: the message as the mailbox stores it. */
  storedMessage: { name: "Mailbox", version: "1.14" },
} as const satisfies Record<string, OfficeRequirement>;

export type OutlookFeature = keyof typeof OUTLOOK_FEATURE_REQUIREMENTS;

/** Why a feature cannot be used on this host. */
export type OutlookFeatureUnavailableReason =
  /** The host reports the requirement set as supported but lacks the method. */
  | "api-unavailable"
  /** The host does not support the requirement set. */
  | "requirement-unsupported";

export type OutlookFeatureUnavailable = {
  readonly reason: OutlookFeatureUnavailableReason;
  readonly status: "unavailable";
};
