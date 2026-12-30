import type { CertifiedEmailEnvelope } from "./certified-email";
import type { DataBoxEnvelope, DataBoxStatedEnvelope } from "./data-box";
import type { SafeId } from "./safe-id";

export { CORRESPONDENCE_SOURCE_CHANGED_CODE } from "./correspondence-codes";

export const CORRESPONDENCE_MAX_BODY_CHARACTERS = 2_000_000;

export const CORRESPONDENCE_CHANNELS = ["email", "data_box", "pec"] as const;
export type CorrespondenceChannel = (typeof CORRESPONDENCE_CHANNELS)[number];

/**
 * A data-box message carries its envelope; its sender and recipient
 * addresses are box IDs. Only an uploaded `.zfo` file files one. A certified
 * email (Italian PEC) carries its certification data as stated in the file;
 * only an uploaded `.eml` file that its content shows to be one files one.
 */
export type CorrespondenceChannelContent =
  | { channel: "email"; dataBox: null; certifiedEmail: null }
  | { channel: "data_box"; dataBox: DataBoxEnvelope; certifiedEmail: null }
  | {
      channel: "pec";
      dataBox: null;
      certifiedEmail: CertifiedEmailEnvelope;
    };

export const CORRESPONDENCE_DIRECTIONS = ["in", "out"] as const;
export type CorrespondenceDirection =
  (typeof CORRESPONDENCE_DIRECTIONS)[number];

export const CORRESPONDENCE_HANDLING_STATES = ["new", "handled"] as const;
export type CorrespondenceHandlingState =
  (typeof CORRESPONDENCE_HANDLING_STATES)[number];

/** The checks a delivered message carries, in the order they read. */
export const CORRESPONDENCE_AUTH_CHECKS = ["spf", "dkim", "dmarc"] as const;
export type CorrespondenceAuthCheck =
  (typeof CORRESPONDENCE_AUTH_CHECKS)[number];

export const CORRESPONDENCE_AUTH_RESULTS = [
  "pass",
  "fail",
  "none",
  "unknown",
] as const;
export type CorrespondenceAuthResult =
  (typeof CORRESPONDENCE_AUTH_RESULTS)[number];

export const CORRESPONDENCE_SCAN_VERDICTS = [
  "clean",
  "infected",
  "unknown",
] as const;
export type CorrespondenceScanVerdict =
  (typeof CORRESPONDENCE_SCAN_VERDICTS)[number];

export const CORRESPONDENCE_MAX_ATTACHMENTS = 25;

/** File metadata is scoped to the upload generation, never to a delivery. */
export const EMAIL_FILING_REFUSALS = [
  "malformed_message",
  "message_too_large",
  "no_sender",
  "no_matter_access",
] as const;
export type EmailFilingRefusal = (typeof EMAIL_FILING_REFUSALS)[number];

export const CORRESPONDENCE_DROP_REASONS = [
  "unknown_recipient",
  "revoked_address",
  "unauthorized_sender",
  "authentication_failed",
  "message_too_large",
  "attachment_rejected",
  "malformed_message",
  "check_unavailable",
] as const;
export type CorrespondenceDropReason =
  (typeof CORRESPONDENCE_DROP_REASONS)[number];

export type CorrespondenceDrop = {
  id: SafeId<"correspondenceDropLog">;
  sender: string;
  receivedAt: string;
  reason: CorrespondenceDropReason;
  /** The attachment that caused it, named only for a sender who may file. */
  attachmentName: string | null;
  setupHint: "configure_sender_spf_dkim_dmarc" | null;
};

export type CorrespondenceDropsPage = {
  items: CorrespondenceDrop[];
  nextCursor: string | null;
  limit: number;
};

/** An email address, or a box ID on the data-box channel. */
export type CorrespondenceAddress = {
  address: string;
  name: string | null;
};

export type CorrespondenceAuthentication = Record<
  CorrespondenceAuthCheck,
  CorrespondenceAuthResult
> & {
  alignedIdentifier: string | null;
};

export const CORRESPONDENCE_INTAKES = [
  "direct",
  "forwarded_inline",
  "forwarded_attachment",
] as const;

export type CorrespondenceAuthenticatedSender = CorrespondenceAuthentication & {
  address: string;
};

export type CorrespondenceOriginalSignature =
  { status: "unverified" } | { status: "verified"; domain: string };

export const CORRESPONDENCE_SOURCES = ["delivery", "upload"] as const;

/** Extracted headers are assertions; only the outer delivery is authenticated. */
export type CorrespondenceDeliveryProvenance = {
  source: "delivery";
  authenticatedSender: CorrespondenceAuthenticatedSender;
} & (
  | { intake: "direct"; originalSignature: null }
  | { intake: "forwarded_inline"; originalSignature: { status: "unverified" } }
  | {
      intake: "forwarded_attachment";
      originalSignature: CorrespondenceOriginalSignature;
    }
);

/**
 * A message read from an email file or a data-box `.zfo` file in the matter.
 * Its headers or envelope are the file's assertions; only a DKIM signature
 * over an email file's own bytes is verified. The uploader is the filer.
 */
type CorrespondenceUploadProvenance = {
  source: "upload";
  sourceEntityId: SafeId<"entity">;
  originalSignature: CorrespondenceOriginalSignature;
};

export type CorrespondenceProvenance =
  CorrespondenceDeliveryProvenance | CorrespondenceUploadProvenance;

export const CORRESPONDENCE_SENDER_KINDS = [
  "verified_alias",
  "shared_mailbox",
] as const;
export type CorrespondenceSenderKind =
  (typeof CORRESPONDENCE_SENDER_KINDS)[number];

export const CORRESPONDENCE_SENDER_SCOPES = [
  "organization",
  "matters",
] as const;
export type CorrespondenceSenderScope =
  (typeof CORRESPONDENCE_SENDER_SCOPES)[number];

export type CorrespondenceActorDisplay =
  { status: "active"; name: string; email: string } | { status: "deleted" };

export type CorrespondenceFiler =
  | {
      type: "user";
      userId: string;
      userName: string | null;
      userStatus: "active" | "deleted";
      filedAt: string;
    }
  | {
      type: "shared_mailbox";
      allowedSenderId: string;
      address: string;
      approvedBy: string;
      approvedByName: string | null;
      approvedByStatus: "active" | "deleted";
      filedAt: string;
    };

/** The parser's output. The authenticated filer is supplied separately. */
export type ParsedCorrespondence = CorrespondenceProvenance &
  Omit<CorrespondenceMessageContent, "direction"> &
  (
    | {
        channel: "email";
        dataBox: null;
        certifiedEmail: null;
        direction: CorrespondenceDirection;
      }
    | {
        channel: "data_box";
        dataBox: DataBoxStatedEnvelope;
        certifiedEmail: null;
        direction: null;
      }
    | {
        channel: "pec";
        dataBox: null;
        certifiedEmail: CertifiedEmailEnvelope;
        direction: CorrespondenceDirection;
      }
  );

/** A record's content other than its provenance and channel. */
export type CorrespondenceMessageContent = {
  direction: CorrespondenceDirection;
  messageId: string | null;
  contentHash: string;
  from: CorrespondenceAddress;
  to: CorrespondenceAddress[];
  cc: CorrespondenceAddress[];
  subject: string;
  sentAt: string | null;
  receivedAt: string;
  inReplyTo: string | null;
  references: string[];
  bodyText: string;
  bodyHtml: string | null;
};

type CorrespondenceListRecord = CorrespondenceProvenance &
  CorrespondenceChannelContent & {
    id: SafeId<"correspondence">;
    subject: string;
    from: CorrespondenceAddress;
    to: CorrespondenceAddress[];
    cc: CorrespondenceAddress[];
    receivedAt: string;
    sentAt: string | null;
    handlingState: CorrespondenceHandlingState;
    assigneeId: string | null;
    coverings: CorrespondenceCoverings;
  };

/** The coverings one read of an original carries; `total` counts them all. */
export const CORRESPONDENCE_COVERINGS_SHOWN = 20;

/** What forwarders sent with an original, oldest first. */
export type CorrespondenceCoverings = {
  total: number;
  items: {
    /** A correspondence record of its own, read like any other. */
    id: SafeId<"correspondence">;
    from: CorrespondenceAddress;
    receivedAt: string;
    /** How the text begins; empty for a message without a plain text. */
    excerpt: string;
    attachmentCount: number;
  }[];
};

export type CorrespondenceListResponse = {
  items: CorrespondenceListRecord[];
  nextCursor: string | null;
  limit: number;
};

/** A contact whose data boxes include the box ID. */
export type CorrespondenceContactMatch = {
  contactId: SafeId<"contact">;
  displayName: string;
};

/** A bounded contact preview; hasMore reports matches omitted from the preview. */
export type CorrespondenceDataBoxContactMatches = {
  matches: CorrespondenceContactMatch[];
  hasMore: boolean;
};

/** Read-only matches of the envelope's box IDs to the organization's contacts. */
export type CorrespondenceDataBoxContacts = {
  sender: CorrespondenceDataBoxContactMatches;
  recipient: CorrespondenceDataBoxContactMatches;
};

export type CorrespondenceDetailResponse = {
  record: CorrespondenceListRecord & {
    direction: CorrespondenceDirection;
    messageId: string | null;
    inReplyTo: string | null;
    references: string[];
    bodyText: string;
    bodyHtml: string | null;
    createdAt: string;
    updatedAt: string;
    /** The original this message was sent with, whose entry lists it. */
    coveringOf: SafeId<"correspondence"> | null;
  };
  filers: CorrespondenceFiler[];
  attachments: {
    entityId: SafeId<"entity">;
    filename: string;
    mediaType: string;
    byteSize: number;
    scanVerdict: CorrespondenceScanVerdict;
  }[];
  /** Null on the email channel. */
  dataBoxContacts: CorrespondenceDataBoxContacts | null;
};

export type CorrespondenceAddressResponse = {
  address: string | null;
  setupHint: string | null;
};
