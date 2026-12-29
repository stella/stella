import { panic, Result, TaggedError } from "better-result";
import PostalMime, {
  type Address,
  addressParser,
  type Attachment,
  type Email,
} from "postal-mime";

import type {
  CorrespondenceMessageContent,
  CorrespondenceProvenance,
} from "@stll/api-contract/correspondence";
import { declareFingerprintFields } from "@stll/errors";
import { load } from "@stll/html";
import { createSha256, sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { normalizeEmail } from "@/api/lib/email/normalized-email";
import { declaredTypeConflict } from "@/api/lib/file-scan/declared-type";
import {
  type ParsedEmail,
  renderEmailBodyHtml,
} from "@/api/lib/files/email-to-html";
import {
  type OutlookMsgEmail,
  type OutlookMsgRecipient,
  parseOutlookMsg,
} from "@/api/lib/files/outlook-msg";
import { resolveUploadMime } from "@/api/lib/files/upload-mime";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import {
  type SanitizedFileName,
  sanitizeFilename,
  trimEndDotsAndSpaces,
} from "@/api/lib/sanitize-filename";

import { findInboundHeaderEnd, INBOUND_MAIL_LIMITS } from "./limits";

export type InboundAttachment = {
  fileName: SanitizedFileName;
  mimeType: string;
  bytes: Uint8Array;
};

/**
 * `statedMimeType` is the sender's own statement. Content identity and the
 * attachment order read it, so they do not depend on how a type is resolved.
 */
type MessageAttachment = InboundAttachment & { statedMimeType: string };

/** The fields an email format states, before shared normalization. */
type MessageFields = {
  fromHeaders: string[];
  to: Address[] | undefined;
  cc: Address[] | undefined;
  subject: string | undefined;
  text: string | undefined;
  html: string | undefined;
  messageId: string | undefined;
  inReplyTo: string | undefined;
  references: string | undefined;
  attachments: Pick<Attachment, "filename" | "mimeType" | "content">[];
};

export type NormalizedInboundMessage = {
  from: string | null;
  to: string[];
  cc: string[];
  date: string | null;
  subject: string | null;
  text: string;
  html: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  attachments: MessageAttachment[];
  contentHash: string;
};

export type ParsedInboundMessage = {
  outerSender: string | null;
  message: NormalizedInboundMessage;
} & (
  | { forwardSource: "none" }
  | ({ forwardSource: "inline" } & ForwardedWith)
  | ({ forwardSource: "attached"; originalRaw: Uint8Array } & ForwardedWith)
);

type ForwardedWith = {
  /** What the forwarder sent with the original; null when that is nothing. */
  covering: NormalizedInboundMessage | null;
};

export type InboundMessageErrorReason =
  | "invalidMime"
  | "invalidFrom"
  | "rawTooLarge"
  | "headersTooLarge"
  | "bodyTooLarge"
  | "tooManyRecipients"
  | "tooManyAttachments"
  | "attachmentTooLarge"
  | "unsafeAttachment";

export class InboundMessageError extends TaggedError("InboundMessageError")<{
  message: string;
  reason: InboundMessageErrorReason;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const INVALID_MAILBOX = /[\s<>;,]/u;
const MESSAGE_ID_PATTERN = /<[^<>\s@]+@[^<>\s@]+>/gu;
const RFC_EXPLICIT_ZONE_DATE =
  /^(?:[a-z]{3},?\s+)?(\d{1,2})\s+([a-z]{3})\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s+([+-]\d{4}|UTC|GMT|UT)$/iu;
const ISO_EXPLICIT_ZONE_DATE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/iu;
const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];
const UNSAFE_ATTACHMENT_EXTENSIONS = new Set([
  "apk",
  "app",
  "bat",
  "cmd",
  "com",
  "command",
  "deb",
  "desktop",
  "dll",
  "dmg",
  "exe",
  "hta",
  "htm",
  "html",
  "ipa",
  "jar",
  "js",
  "jse",
  "lnk",
  "mjs",
  "msi",
  "pif",
  "pkg",
  "ps1",
  "py",
  "reg",
  "rpm",
  "scf",
  "scr",
  "sh",
  "svg",
  "url",
  "vbe",
  "vbs",
  "wasm",
  "wsf",
  "xht",
  "xhtml",
]);
const UNSAFE_ATTACHMENT_MIME_TYPES = new Set([
  "application/hta",
  "application/javascript",
  "application/x-msdownload",
  "application/x-msdos-program",
  "application/x-msi",
  "application/x-sh",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/html",
  "text/javascript",
]);

/**
 * Why a message was refused, and by which attachment. A plain value, not the
 * error: errors reach the logs, and a file name does not belong there.
 */
type MessageRefusal = {
  reason: InboundMessageErrorReason;
  attachmentName: SanitizedFileName | null;
};

/** A refused delivery, with its one stated author when that much was read. */
export type InboundRefusal = MessageRefusal & { outerSender: string | null };

const fail = (reason: InboundMessageErrorReason) =>
  Result.err(new InboundMessageError({ reason, message: reason }));

const refuse = (
  reason: InboundMessageErrorReason,
  attachmentName: SanitizedFileName | null = null,
) => Result.err({ reason, attachmentName } satisfies MessageRefusal);

const refusalError = ({ reason }: MessageRefusal) =>
  new InboundMessageError({ reason, message: reason });

/** The one mailbox a text reads as, or null for none, several or a group. */
const readMailbox = (value: string): string | null => {
  const [address, ...rest] = addressParser(value);
  // A group has members and no address of its own.
  if (rest.length > 0 || !address?.address) {
    return null;
  }
  return normalizeEmail(address.address);
};

const normalizeMailbox = (address: Address): string | null => {
  if (address.group || !address.address) {
    return null;
  }
  // Read once more as a bare address: quotes a local part does not need are
  // gone (`"j.doe"@example.test`), and what is left must read as itself.
  const mailbox = readMailbox(normalizeEmail(address.address));
  if (mailbox === null || readMailbox(mailbox) !== mailbox) {
    return null;
  }
  const at = mailbox.lastIndexOf("@");
  if (
    at <= 0 ||
    at === mailbox.length - 1 ||
    INVALID_MAILBOX.test(mailbox) ||
    mailbox.indexOf("@") !== at
  ) {
    return null;
  }
  return mailbox;
};

const QUOTED_OR_COMMENT = /"(?:[^"\\]|\\.)*"|\((?:[^()\\]|\\.)*\)/gu;

/**
 * Two addresses without a comma between them, in angle brackets or bare. The
 * parser keeps one and names it by the other.
 */
const runsAddressesTogether = (value: string): boolean => {
  const unquoted = value.replace(QUOTED_OR_COMMENT, "");
  const angle = unquoted.indexOf("<");
  return angle === -1
    ? unquoted.indexOf("@") !== unquoted.lastIndexOf("@")
    : angle !== unquoted.lastIndexOf("<");
};

export const parseOneMailbox = (value: string): string | null => {
  if (runsAddressesTogether(value)) {
    return null;
  }
  const [address, ...rest] = addressParser(value);
  return rest.length === 0 && address !== undefined
    ? normalizeMailbox(address)
    : null;
};

const normalizeAddresses = (addresses: Address[] = []): string[] => {
  const result: string[] = [];
  for (const address of addresses) {
    if (address.group) {
      for (const member of address.group) {
        const mailbox = normalizeMailbox(member);
        if (mailbox) {
          result.push(mailbox);
        }
      }
      continue;
    }
    const mailbox = normalizeMailbox(address);
    if (mailbox) {
      result.push(mailbox);
    }
  }
  return result;
};

const normalizeHeaderId = (value: string | undefined): string | null => {
  const id = value?.match(MESSAGE_ID_PATTERN)?.at(0);
  if (!id) {
    return null;
  }
  const at = id.lastIndexOf("@");
  return `${id.slice(0, at + 1)}${id.slice(at + 1, -1).toLowerCase()}>`;
};

const normalizeReferences = (value = ""): string[] =>
  Array.from(value.matchAll(MESSAGE_ID_PATTERN)).flatMap(([id]) => {
    const normalized = normalizeHeaderId(id);
    return normalized ? [normalized] : [];
  });

const parseExplicitDateParts = (value: string) => {
  const rfc = RFC_EXPLICIT_ZONE_DATE.exec(value);
  if (rfc) {
    return {
      year: Number(rfc[3]),
      month: MONTHS.indexOf(rfc[2]?.toLowerCase() ?? "") + 1,
      day: Number(rfc[1]),
      hour: Number(rfc[4]),
      minute: Number(rfc[5]),
      second: Number(rfc[6] ?? 0),
      zone: rfc[7] ?? "",
    };
  }
  const iso = ISO_EXPLICIT_ZONE_DATE.exec(value);
  if (!iso) {
    return null;
  }
  return {
    year: Number(iso[1]),
    month: Number(iso[2]),
    day: Number(iso[3]),
    hour: Number(iso[4]),
    minute: Number(iso[5]),
    second: Number(iso[6] ?? 0),
    zone: iso[7] ?? "",
  };
};

const hasInvalidDateOffset = (zone: string): boolean => {
  const numericZone = /^[+-](\d{2}):?(\d{2})$/u.exec(zone);
  return (
    zone === "-0000" ||
    zone === "-00:00" ||
    (numericZone !== null &&
      (Number(numericZone[1]) > 23 || Number(numericZone[2]) > 59))
  );
};

const explicitZoneDate = (value: string): string | null => {
  const trimmed = value
    .trim()
    .replace(/\s\([^()]*\)$/u, "")
    .trimEnd();
  const parts = parseExplicitDateParts(trimmed);
  if (!parts || hasInvalidDateOffset(parts.zone)) {
    return null;
  }
  const { year, month, day, hour, minute, second } = parts;
  if (
    Result.try(() =>
      Temporal.PlainDateTime.from(
        { year, month, day, hour, minute, second },
        { overflow: "reject" },
      ),
    ).isErr()
  ) {
    return null;
  }
  // RFC 5322 dates are a legacy protocol grammar that Temporal cannot parse.
  const epoch = new Date(trimmed).getTime();
  return Number.isFinite(epoch) ? new Date(epoch).toISOString() : null;
};

const checkRaw = (
  raw: Uint8Array,
  maxBytes: number,
): Result<number, InboundMessageError> => {
  if (raw.byteLength > maxBytes) {
    return fail("rawTooLarge");
  }
  const headerEnd = findInboundHeaderEnd(raw);
  return headerEnd === null ? fail("headersTooLarge") : Result.ok(headerEnd);
};

const rawDateHeader = (raw: Uint8Array, headerEnd: number): string | null => {
  const headers = new TextDecoder("latin1")
    .decode(raw.subarray(0, headerEnd))
    .replace(/\r?\n[\t ]+/gu, " ");
  const dates = headers.split(/\r?\n/u).flatMap((line) => {
    const match = /^date:(.*)$/iu.exec(line);
    return match ? [match[1]?.trimStart() ?? ""] : [];
  });
  return dates.length === 1 ? (dates.at(0) ?? null) : null;
};

const parseMime = async (raw: Uint8Array, maxBytes: number) => {
  const headerEnd = checkRaw(raw, maxBytes);
  if (headerEnd.isErr()) {
    return headerEnd;
  }
  const parsed = await Result.tryPromise({
    try: async () =>
      await PostalMime.parse(raw, {
        attachmentEncoding: "arraybuffer",
        forceRfc822Attachments: true,
        maxNestingDepth: INBOUND_MAIL_LIMITS.mimeDepth,
        maxHeadersSize: INBOUND_MAIL_LIMITS.headerBytes,
        maxRfc822NestingDepth: 0,
      }),
    catch: () =>
      new InboundMessageError({
        reason: "invalidMime",
        message: "invalidMime",
      }),
  });
  if (parsed.isErr()) {
    return parsed;
  }
  return Result.ok({
    email: parsed.value,
    date: explicitZoneDate(rawDateHeader(raw, headerEnd.value) ?? ""),
  });
};

const checkedOuterSender = (
  email: Email,
): Result<string | null, InboundMessageError> => {
  const fromHeaders = email.headers.filter(({ key }) => key === "from");
  if (fromHeaders.length === 0) {
    return Result.ok(null);
  }
  if (fromHeaders.length !== 1) {
    return fail("invalidFrom");
  }
  const header = fromHeaders.at(0);
  if (!header) {
    return fail("invalidFrom");
  }
  const mailbox = parseOneMailbox(header.value);
  return mailbox ? Result.ok(mailbox) : fail("invalidFrom");
};

const normalizeText = (value: string | undefined): string =>
  (value ?? "").replace(/\r\n?/gu, "\n").trim();

const sanitizeBodyHtml = (
  html: string | undefined,
): Result<string | null, MessageRefusal> => {
  if (!html) {
    return Result.ok(null);
  }
  if (Buffer.byteLength(html) > INBOUND_MAIL_LIMITS.bodyBytes) {
    return refuse("bodyTooLarge");
  }
  const parsed = {
    subject: null,
    from: null,
    to: [],
    cc: [],
    bcc: [],
    date: null,
    body: { type: "html", html },
    inlineImages: [],
    attachments: [],
    certified: null,
  } satisfies ParsedEmail;
  // A MIME part's closing line break is transport framing, not content; the
  // text body is trimmed the same way, so both formats hash alike.
  return Result.ok(
    load(renderEmailBodyHtml(parsed))("body").html()?.trim() ?? null,
  );
};

const isExecutableContent = (bytes: Uint8Array) =>
  (bytes[0] === 0x7f &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x46) ||
  (bytes[0] === 0x4d && bytes[1] === 0x5a) ||
  (bytes[0] === 0x23 && bytes[1] === 0x21);

/** Reads the extension as a file system would, past invisible characters. */
const hasUnsafeExtension = (name: string) =>
  UNSAFE_ATTACHMENT_EXTENSIONS.has(
    trimEndDotsAndSpaces(name.replaceAll(/\p{C}/gu, ""))
      .split(".")
      .at(-1)
      ?.toLowerCase() ?? "",
  );

/**
 * What filing does with a message's attachments. `store_each` stores every
 * attachment as its own matter file, so an executable type rejects the whole
 * message. `retain_in_file` leaves them inside an email file the upload path
 * already stored and scanned; the document limit bounds the file, and its
 * parts are fingerprinted without creating attachment records.
 */
type AttachmentPolicy = "store_each" | "retain_in_file";

const ATTACHMENT_POLICY_BY_SOURCE = {
  delivery: "store_each",
  upload: "retain_in_file",
} as const satisfies Record<
  CorrespondenceProvenance["source"],
  AttachmentPolicy
>;

const checkedAttachments = (
  stated: MessageFields["attachments"],
  policy: AttachmentPolicy,
): Result<MessageAttachment[], MessageRefusal> => {
  const storeEach = policy === "store_each";
  if (storeEach && stated.length > INBOUND_MAIL_LIMITS.attachmentCount) {
    return refuse("tooManyAttachments");
  }
  let remainingBytes = FILE_SIZE_LIMIT_BYTES.document;
  const attachments: MessageAttachment[] = [];
  for (const attachment of stated) {
    const statedMimeType =
      attachment.mimeType.toLowerCase().split(";").at(0)?.trim() ?? "";
    const statedName = attachment.filename ?? "attachment";
    const fileName = sanitizeFilename(statedName);
    if (
      storeEach &&
      (hasUnsafeExtension(statedName) ||
        hasUnsafeExtension(fileName) ||
        UNSAFE_ATTACHMENT_MIME_TYPES.has(statedMimeType))
    ) {
      return refuse("unsafeAttachment", fileName);
    }
    const bytes =
      typeof attachment.content === "string"
        ? new TextEncoder().encode(attachment.content)
        : new Uint8Array(attachment.content);
    if (!storeEach) {
      remainingBytes -= bytes.byteLength;
      if (remainingBytes < 0) {
        return refuse("rawTooLarge");
      }
    }
    if (storeEach && bytes.byteLength > INBOUND_MAIL_LIMITS.attachmentBytes) {
      return refuse("attachmentTooLarge", fileName);
    }
    if (storeEach && isExecutableContent(bytes)) {
      return refuse("unsafeAttachment", fileName);
    }
    // A refused attachment refuses the whole message, so a type read from the
    // name never causes one: the statement stands where the resolved type is
    // unsafe or the bytes contradict it. The type is read from the stored
    // name, which is the one the scan reads.
    const resolvedMimeType = resolveUploadMime({
      declaredMime: statedMimeType,
      statedName: fileName,
    });
    const mimeType =
      UNSAFE_ATTACHMENT_MIME_TYPES.has(resolvedMimeType) ||
      declaredTypeConflict(resolvedMimeType, bytes) !== null
        ? statedMimeType
        : resolvedMimeType;
    attachments.push({ fileName, mimeType, statedMimeType, bytes });
  }
  // Content dedup ignores MIME part order, so ordinal attachment links must
  // use the same canonical order when different deliveries resume a filing.
  return Result.ok(
    attachments
      .map((attachment) => ({
        attachment,
        key: JSON.stringify([
          attachment.statedMimeType,
          hashSha256Hex(attachment.bytes),
        ]),
      }))
      .toSorted((a, b) => (a.key < b.key ? -1 : Number(a.key > b.key)))
      .map(({ attachment }) => attachment),
  );
};

const contentHash = (
  message: Omit<NormalizedInboundMessage, "contentHash">,
): string => {
  const hash = createSha256();
  hash.update(
    JSON.stringify({
      from: message.from,
      to: message.to.toSorted(),
      cc: message.cc.toSorted(),
      date: message.date,
      subject: message.subject,
      text: message.text,
      html: message.html,
    }),
  );
  const attachmentFingerprints = message.attachments.map(
    ({ statedMimeType, bytes }) => [statedMimeType, hashSha256Hex(bytes)],
  );
  for (const fingerprint of attachmentFingerprints
    .map((parts) => JSON.stringify(parts))
    .toSorted()) {
    hash.update(fingerprint);
  }
  return hash.digest("hex");
};

const mimeMessageFields = (email: Email): MessageFields => ({
  fromHeaders: email.headers
    .filter(({ key }) => key === "from")
    .map(({ value }) => value),
  to: email.to,
  cc: email.cc,
  subject: email.subject,
  text: email.text,
  html: email.html,
  messageId: email.messageId,
  inReplyTo: email.inReplyTo,
  references: email.references,
  attachments: email.attachments,
});

const outlookAddress = ({ name, email }: OutlookMsgRecipient): Address => ({
  name: name ?? "",
  address: email ?? "",
});

// Outlook stores the sender's SMTP address as a property, not a header; an
// Exchange-only sender address fails mailbox parsing like a malformed From.
const outlookMessageFields = (message: OutlookMsgEmail): MessageFields => ({
  fromHeaders: message.fromEmail === null ? [] : [message.fromEmail],
  to: message.to.map(outlookAddress),
  cc: message.cc.map(outlookAddress),
  subject: message.subject ?? undefined,
  text: message.text ?? undefined,
  html: message.html ?? undefined,
  messageId: message.messageId ?? undefined,
  inReplyTo: message.inReplyTo ?? undefined,
  references: message.references ?? undefined,
  // Embedded Outlook items carry no binary data; the file preview skips them
  // the same way.
  attachments: message.attachments.flatMap(({ fileName, mimeType, bytes }) =>
    bytes === null
      ? []
      : [
          {
            filename: fileName,
            mimeType: mimeType ?? "application/octet-stream",
            content: bytes,
          },
        ],
  ),
});

type NormalizeMessageOptions = {
  fields: MessageFields;
  date: string | null;
  policy: AttachmentPolicy;
};

const normalizeMessage = ({
  fields,
  date,
  policy,
}: NormalizeMessageOptions): Result<NormalizedInboundMessage, MessageRefusal> =>
  Result.gen(function* () {
    if (fields.fromHeaders.length > 1) {
      return refuse("invalidFrom");
    }
    const fromHeader = fields.fromHeaders.at(0);
    const from = fromHeader === undefined ? null : parseOneMailbox(fromHeader);
    if (fromHeader !== undefined && !from) {
      return refuse("invalidFrom");
    }
    const to = normalizeAddresses(fields.to);
    const cc = normalizeAddresses(fields.cc);
    if (to.length + cc.length > INBOUND_MAIL_LIMITS.recipients) {
      return refuse("tooManyRecipients");
    }
    const text = normalizeText(fields.text);
    const html = yield* sanitizeBodyHtml(fields.html);
    if (
      text.length > INBOUND_MAIL_LIMITS.bodyCharacters ||
      (html !== null && html.length > INBOUND_MAIL_LIMITS.bodyCharacters) ||
      Buffer.byteLength(text) > INBOUND_MAIL_LIMITS.bodyBytes ||
      (html && Buffer.byteLength(html) > INBOUND_MAIL_LIMITS.bodyBytes)
    ) {
      return refuse("bodyTooLarge");
    }
    const message = {
      from,
      to,
      cc,
      date,
      subject: fields.subject?.trim() ?? null,
      text,
      html,
      messageId: normalizeHeaderId(fields.messageId),
      inReplyTo: normalizeHeaderId(fields.inReplyTo),
      references: normalizeReferences(fields.references),
      attachments: yield* checkedAttachments(fields.attachments, policy),
    };
    return Result.ok({ ...message, contentHash: contentHash(message) });
  });

const FORWARD_MARKER =
  /^(?:-{2,}\s*(?:forwarded message|original message|původní zpráva|ursprüngliche nachricht|message transféré|mensaje reenviado|messaggio inoltrato)\s*-{2,}|begin forwarded message:|début du message transféré\s*:|anfang der weitergeleiteten nachricht\s*:|inicio del mensaje reenviado\s*:|začátek přeposlané zprávy\s*:?)$/iu;
const ORIGINAL_QUOTE_MARKER =
  /^-{2,}\s*(?:original message|původní zpráva|ursprüngliche nachricht)\s*-{2,}$/iu;
const FORWARD_SUBJECT_PREFIX =
  /^\s*(?:(?:fw|fwd|wg|přep|tr|transféré)\s*:|přeposlaná zpráva(?:\s*:|\s*$))/iu;
const HEADER_KIND = {
  from: "from",
  von: "from",
  od: "from",
  de: "from",
  da: "from",
  to: "to",
  an: "to",
  komu: "to",
  à: "to",
  para: "to",
  a: "to",
  cc: "cc",
  kopie: "cc",
  sent: "date",
  gesendet: "date",
  odesláno: "date",
  envoyé: "date",
  enviado: "date",
  inviato: "date",
  date: "date",
  datum: "date",
  fecha: "date",
  subject: "subject",
  betreff: "subject",
  předmět: "subject",
  objet: "subject",
  asunto: "subject",
  oggetto: "subject",
} as const;
const FORWARD_HEADER = new RegExp(
  `^(${Object.keys(HEADER_KIND).join("|")})\\s*:\\s*(.*)$`,
  "iu",
);

const forwardMarkerIndex = (
  lines: string[],
  subject: string | null,
): number | null => {
  const markers = lines.flatMap((line, index) =>
    FORWARD_MARKER.test(line.trim()) ? [index] : [],
  );
  if (markers.length !== 1) {
    return null;
  }
  const marker = markers.at(0);
  if (marker === undefined) {
    return null;
  }
  if (
    ORIGINAL_QUOTE_MARKER.test(lines[marker]?.trim() ?? "") &&
    !FORWARD_SUBJECT_PREFIX.test(subject ?? "")
  ) {
    return null;
  }
  return marker;
};

const parseForwardHeaders = (lines: string[], marker: number) => {
  const headers = new Map<string, string>();
  let index = marker + 1;
  while (index < lines.length && index < marker + 24) {
    const line = lines.at(index)?.trim() ?? "";
    if (!line) {
      index += 1;
      if (headers.size > 0) {
        break;
      }
      continue;
    }
    const match = FORWARD_HEADER.exec(line);
    if (!match) {
      break;
    }
    const label = match.at(1)?.toLowerCase();
    const value = match.at(2)?.trim();
    if (!label || !value) {
      return null;
    }
    const kind = Object.entries(HEADER_KIND)
      .find(([name]) => name === label)
      ?.at(1);
    if (!kind || headers.has(kind)) {
      return null;
    }
    headers.set(kind, value);
    index += 1;
  }
  return { headers, index };
};

type CoveringOfOptions = {
  original: NormalizedInboundMessage;
  sent: NormalizedInboundMessage;
};

/**
 * What was sent with an original, null if nothing was. The original is part of
 * its identity: the same words sent with another original, or by themselves,
 * are another message.
 */
const coveringOf = ({
  original,
  sent,
}: CoveringOfOptions): NormalizedInboundMessage | null =>
  sent.text !== "" ||
  sent.attachments.length > 0 ||
  (sent.html !== null && load(sent.html).text().trim() !== "")
    ? {
        ...sent,
        contentHash: hashSha256Hex(
          JSON.stringify([
            sent.contentHash,
            original.messageId,
            original.contentHash,
          ]),
        ),
      }
    : null;

type InlineForward = ForwardedWith & { message: NormalizedInboundMessage };

const parseInlineForward = (
  outer: NormalizedInboundMessage,
): InlineForward | null => {
  const lines = outer.text.split("\n");
  const marker = forwardMarkerIndex(lines, outer.subject);
  if (marker === null) {
    return null;
  }
  const block = parseForwardHeaders(lines, marker);
  if (block === null) {
    return null;
  }
  const { headers, index } = block;
  const fromHeader = headers.get("from");
  const toHeader = headers.get("to");
  const date = headers.get("date");
  const subject = headers.get("subject");
  const normalizedDate = explicitZoneDate(date ?? "");
  if (!fromHeader || !toHeader || !subject || !normalizedDate) {
    return null;
  }
  const from = parseOneMailbox(fromHeader);
  const to = normalizeAddresses(addressParser(toHeader, { flatten: true }));
  const ccHeader = headers.get("cc");
  const cc = ccHeader
    ? normalizeAddresses(addressParser(ccHeader, { flatten: true }))
    : [];
  if (
    !from ||
    to.length === 0 ||
    to.length + cc.length > INBOUND_MAIL_LIMITS.recipients
  ) {
    return null;
  }
  const text = normalizeText(lines.slice(index).join("\n"));
  if (!text) {
    return null;
  }
  const message = {
    from,
    to,
    cc,
    date: normalizedDate,
    subject,
    text,
    html: null,
    messageId: null,
    inReplyTo: null,
    references: [],
    // Nothing says which of the two a file came with.
    attachments: outer.attachments,
  };
  const note = {
    ...outer,
    text: normalizeText(lines.slice(0, marker).join("\n")),
    html: null,
    attachments: [],
  };
  const original = { ...message, contentHash: contentHash(message) };
  return {
    message: original,
    covering: coveringOf({
      original,
      sent: { ...note, contentHash: contentHash(note) },
    }),
  };
};

export const parseInboundMessage = async (
  raw: Uint8Array,
): Promise<Result<ParsedInboundMessage, InboundRefusal>> => {
  const outer = await parseMime(raw, INBOUND_MAIL_LIMITS.rawBytes);
  if (outer.isErr()) {
    return Result.err({
      reason: outer.error.reason,
      attachmentName: null,
      outerSender: null,
    });
  }
  const { email: outerEmail, date: outerDate } = outer.value;
  const outerSender = checkedOuterSender(outerEmail);
  if (outerSender.isErr()) {
    return Result.err({
      reason: outerSender.error.reason,
      attachmentName: null,
      outerSender: null,
    });
  }
  const statedBySender = (refusal: MessageRefusal): InboundRefusal => ({
    ...refusal,
    outerSender: outerSender.value,
  });
  const rfc822Parts = outerEmail.attachments.filter(
    ({ mimeType }) => mimeType.toLowerCase() === "message/rfc822",
  );
  const part = rfc822Parts.length === 1 ? rfc822Parts.at(0) : undefined;
  const outerFields = mimeMessageFields(outerEmail);
  const normalizeOuter = (attachments: MessageFields["attachments"]) =>
    normalizeMessage({
      fields: { ...outerFields, attachments },
      date: outerDate,
      policy: ATTACHMENT_POLICY_BY_SOURCE.delivery,
    }).mapError(statedBySender);
  const wholeMessage = () =>
    normalizeOuter(outerFields.attachments).map(
      (message) =>
        ({
          outerSender: outerSender.value,
          message,
          forwardSource: "none",
        }) satisfies ParsedInboundMessage,
    );
  // An attached original is no file of the message it came with.
  const beside = normalizeOuter(
    outerFields.attachments.filter((attachment) => attachment !== part),
  );
  if (beside.isErr()) {
    return beside;
  }
  if (
    (beside.value.inReplyTo !== null || beside.value.references.length > 0) &&
    !FORWARD_SUBJECT_PREFIX.test(beside.value.subject ?? "")
  ) {
    return wholeMessage();
  }
  if (part) {
    const bytes =
      typeof part.content === "string"
        ? new TextEncoder().encode(part.content)
        : new Uint8Array(part.content);
    if (bytes.byteLength > INBOUND_MAIL_LIMITS.attachmentBytes) {
      return refuse(
        "attachmentTooLarge",
        sanitizeFilename(part.filename ?? "attachment"),
      ).mapError(statedBySender);
    }
    const attached = await parseMime(bytes, INBOUND_MAIL_LIMITS.rawBytes);
    const fromHeaders = attached.isOk()
      ? attached.value.email.headers.filter(({ key }) => key === "from")
      : [];
    const fromHeader = fromHeaders.at(0);
    if (
      attached.isOk() &&
      fromHeaders.length === 1 &&
      fromHeader &&
      parseOneMailbox(fromHeader.value)
    ) {
      const original = normalizeMessage({
        fields: mimeMessageFields(attached.value.email),
        date: attached.value.date,
        policy: ATTACHMENT_POLICY_BY_SOURCE.delivery,
      }).mapError(statedBySender);
      if (original.isErr()) {
        return original;
      }
      if (
        original.value.attachments.length + beside.value.attachments.length >
        INBOUND_MAIL_LIMITS.attachmentCount
      ) {
        return refuse("tooManyAttachments").mapError(statedBySender);
      }
      return Result.ok({
        outerSender: outerSender.value,
        message: original.value,
        forwardSource: "attached",
        originalRaw: bytes,
        covering: coveringOf({ original: original.value, sent: beside.value }),
      } satisfies ParsedInboundMessage);
    }
  }
  const whole = wholeMessage();
  if (whole.isErr() || rfc822Parts.length > 1) {
    return whole;
  }
  const forwarded = parseInlineForward(whole.value.message);
  return forwarded === null
    ? whole
    : Result.ok({
        outerSender: outerSender.value,
        ...forwarded,
        forwardSource: "inline",
      } satisfies ParsedInboundMessage);
};

export const EMAIL_FILE_FORMATS = ["eml", "msg"] as const;
export type EmailFileFormat = (typeof EMAIL_FILE_FORMATS)[number];

const parseOutlookFile = (
  bytes: ArrayBuffer,
): Result<NormalizedInboundMessage, InboundMessageError> => {
  if (bytes.byteLength > FILE_SIZE_LIMIT_BYTES.document) {
    return fail("rawTooLarge");
  }
  const parsed = Result.try({
    try: () => parseOutlookMsg(bytes, bytes.byteLength),
    catch: () =>
      new InboundMessageError({
        reason: "invalidMime",
        message: "invalidMime",
      }),
  });
  return parsed.andThen((message) =>
    normalizeMessage({
      fields: outlookMessageFields(message),
      date: explicitZoneDate(message.submittedAt ?? ""),
      policy: ATTACHMENT_POLICY_BY_SOURCE.upload,
    }).mapError(refusalError),
  );
};

type ParseEmailFileOptions = {
  bytes: ArrayBuffer;
  format: EmailFileFormat;
};

/**
 * Reads a stored email file as one message under the document size limit. The file
 * is the message itself, so a forward inside it is not extracted, and its
 * attachments stay inside it under the upload attachment policy.
 */
export const parseEmailFile = async ({
  bytes,
  format,
}: ParseEmailFileOptions): Promise<
  Result<NormalizedInboundMessage, InboundMessageError>
> => {
  switch (format) {
    case "eml": {
      const parsed = await parseMime(
        new Uint8Array(bytes),
        FILE_SIZE_LIMIT_BYTES.document,
      );
      if (parsed.isErr()) {
        return parsed;
      }
      return normalizeMessage({
        fields: mimeMessageFields(parsed.value.email),
        date: parsed.value.date,
        policy: ATTACHMENT_POLICY_BY_SOURCE.upload,
      }).mapError(refusalError);
    }
    case "msg":
      return parseOutlookFile(bytes);
    default:
      format satisfies never;
      return panic("Unhandled email file format");
  }
};

type CorrespondenceContent = CorrespondenceMessageContent & {
  channel: "email";
  dataBox: null;
  certifiedEmail: null;
};

type CorrespondenceFromMessageOptions<
  TProvenance extends CorrespondenceProvenance,
> = {
  message: NormalizedInboundMessage & { from: string };
  provenance: TProvenance;
  /** The authenticated outer sender, or the uploader's address. */
  sender: string;
  receivedAt: string;
};

/** The one field mapping from a normalized message to a correspondence record. */
export const correspondenceFromMessage = <
  TProvenance extends CorrespondenceProvenance,
>({
  message,
  provenance,
  sender,
  receivedAt,
}: CorrespondenceFromMessageOptions<TProvenance>): TProvenance &
  CorrespondenceContent => {
  const content: CorrespondenceContent = {
    channel: "email",
    dataBox: null,
    certifiedEmail: null,
    direction: message.from === sender ? "out" : "in",
    from: { address: message.from, name: null },
    to: message.to.map((address) => ({ address, name: null })),
    cc: message.cc.map((address) => ({ address, name: null })),
    subject: message.subject ?? "",
    sentAt: message.date,
    receivedAt,
    messageId: message.messageId,
    contentHash: message.contentHash,
    inReplyTo: message.inReplyTo,
    references: message.references,
    bodyText: message.text,
    bodyHtml: message.html,
  };
  return { ...provenance, ...content };
};
