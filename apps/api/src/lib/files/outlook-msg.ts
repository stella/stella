import { Result } from "better-result";

import { decodeDeclared } from "@stll/mojibake/declared-charset";

import { CompoundFile } from "@/api/lib/files/compound-file";
import type { CompoundFileParseError } from "@/api/lib/files/compound-file";

const UINT32_RANGE = 4_294_967_296n;

const RECIPIENT_TYPE = {
  to: 1,
  cc: 2,
  bcc: 3,
} as const;

const RECIPIENT_STORAGE_PREFIX = "__recip_version1.0_";
const ATTACHMENT_STORAGE_PREFIX = "__attach_version1.0_";
const PROPERTY_STREAM_RE = /^__substg1\.0_(?<tag>[0-9a-f]{8})$/iu;

const PROPERTY_TYPE = {
  int32: "0003",
  fileTime: "0040",
  ansiString: "001e",
  unicodeString: "001f",
  binary: "0102",
} as const;

const PROPERTY_ID = {
  subject: "0037",
  senderName: "0c1a",
  senderEmail: "0c1f",
  senderSmtpAddress: "5d01",
  body: "1000",
  bodyHtml: "1013",
  clientSubmitTime: "0039",
  messageDeliveryTime: "0e06",
  internetMessageId: "1035",
  inReplyToId: "1042",
  internetReferences: "1039",
  recipientType: "0c15",
  displayName: "3001",
  email: "3003",
  smtpAddress: "39fe",
  attachmentData: "3701",
  attachmentFilename: "3707",
  attachmentShortFilename: "3704",
  attachmentContentId: "3712",
  attachmentMimeTag: "370e",
  messageCodePage: "3ffd",
  internetCodePage: "3fde",
} as const;

type OutlookMsgAttachment = {
  contentId: string | null;
  fileName: string | null;
  mimeType: string | null;
  bytes: Uint8Array | null;
};

export type OutlookMsgRecipient = {
  name: string | null;
  email: string | null;
  type: "to" | "cc" | "bcc";
};

export type OutlookMsgEmail = {
  subject: string | null;
  fromName: string | null;
  fromEmail: string | null;
  to: OutlookMsgRecipient[];
  cc: OutlookMsgRecipient[];
  bcc: OutlookMsgRecipient[];
  date: string | null;
  /** The sender's submit time, the counterpart of an RFC 5322 Date header. */
  submittedAt: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  html: string | null;
  text: string | null;
  attachments: OutlookMsgAttachment[];
};

type MsgProperty = {
  id: string;
  type: string;
  bytes: Uint8Array;
};

/**
 * The .msg parser's callers (`parseEmail`) convert a thrown parse error at
 * their boundary, so a typed reader failure surfaces here as that error.
 */
const unwrapParse = <T>(result: Result<T, CompoundFileParseError>): T => {
  if (Result.isError(result)) {
    throw result.error;
  }
  return result.value;
};

type IndexedMsgStreams = {
  rootStreams: CompoundFile["streamEntries"][number][];
  directChildrenByStorage: Map<string, CompoundFile["streamEntries"][number][]>;
  recipientStorageNames: string[];
  attachmentStorageNames: string[];
};

const indexMsgStreams = (compoundFile: CompoundFile): IndexedMsgStreams => {
  const rootStreams: CompoundFile["streamEntries"][number][] = [];
  const directChildrenByStorage = new Map<
    string,
    CompoundFile["streamEntries"][number][]
  >();
  const recipientNames = new Set<string>();
  const attachmentNames = new Set<string>();

  for (const streamEntry of compoundFile.streamEntries) {
    const { path } = streamEntry;
    if (path.length === 1) {
      rootStreams.push(streamEntry);
      continue;
    }
    const storageName = path.at(0);
    if (storageName === undefined) {
      continue;
    }
    if (storageName.startsWith(RECIPIENT_STORAGE_PREFIX)) {
      recipientNames.add(storageName);
    } else if (storageName.startsWith(ATTACHMENT_STORAGE_PREFIX)) {
      attachmentNames.add(storageName);
    }
    if (path.length === 2) {
      const bucket = directChildrenByStorage.get(storageName);
      if (bucket) {
        bucket.push(streamEntry);
      } else {
        directChildrenByStorage.set(storageName, [streamEntry]);
      }
    }
  }

  return {
    rootStreams,
    directChildrenByStorage,
    recipientStorageNames: [...recipientNames].toSorted(),
    attachmentStorageNames: [...attachmentNames].toSorted(),
  };
};

const collectProperties = (
  compoundFile: CompoundFile,
  streams: readonly CompoundFile["streamEntries"][number][],
): Map<string, MsgProperty> => {
  const properties = new Map<string, MsgProperty>();
  for (const streamEntry of streams) {
    const name = streamEntry.path.at(-1);
    if (!name) {
      continue;
    }
    const match = PROPERTY_STREAM_RE.exec(name);
    if (!match) {
      continue;
    }
    const propertyTag = match.groups?.["tag"]?.toLowerCase();
    if (!propertyTag) {
      continue;
    }

    const property = {
      id: propertyTag.slice(0, 4),
      type: propertyTag.slice(4, 8),
      bytes: unwrapParse(compoundFile.readStream(streamEntry.entry)),
    };
    properties.set(propertyTag, property);
  }
  return properties;
};

const EMPTY_STREAM_ENTRIES: readonly CompoundFile["streamEntries"][number][] =
  [];

const readRecipients = (
  compoundFile: CompoundFile,
  indexed: IndexedMsgStreams,
  readAnsi: AnsiReader,
): OutlookMsgRecipient[] => {
  const recipients: OutlookMsgRecipient[] = [];

  for (const storageName of indexed.recipientStorageNames) {
    const properties = collectProperties(
      compoundFile,
      indexed.directChildrenByStorage.get(storageName) ?? EMPTY_STREAM_ENTRIES,
    );

    recipients.push({
      name: getString(properties, PROPERTY_ID.displayName, readAnsi),
      email:
        getString(properties, PROPERTY_ID.smtpAddress, readAnsi) ??
        getString(properties, PROPERTY_ID.email, readAnsi),
      type: getRecipientKind(getInt32(properties, PROPERTY_ID.recipientType)),
    });
  }

  return recipients;
};

const readAttachments = (
  compoundFile: CompoundFile,
  indexed: IndexedMsgStreams,
  readAnsi: AnsiReader,
): OutlookMsgAttachment[] => {
  const attachments: OutlookMsgAttachment[] = [];

  for (const storageName of indexed.attachmentStorageNames) {
    const properties = collectProperties(
      compoundFile,
      indexed.directChildrenByStorage.get(storageName) ?? EMPTY_STREAM_ENTRIES,
    );
    attachments.push({
      contentId: getString(
        properties,
        PROPERTY_ID.attachmentContentId,
        readAnsi,
      ),
      fileName:
        getString(properties, PROPERTY_ID.attachmentFilename, readAnsi) ??
        getString(properties, PROPERTY_ID.attachmentShortFilename, readAnsi),
      mimeType: getString(properties, PROPERTY_ID.attachmentMimeTag, readAnsi),
      bytes: getBinary(properties, PROPERTY_ID.attachmentData),
    });
  }

  return attachments;
};

const getProperty = (
  properties: Map<string, MsgProperty>,
  propertyId: string,
  type: string,
): MsgProperty | undefined => properties.get(`${propertyId}${type}`);

const getRecipientKind = (
  recipientType: number | null,
): OutlookMsgRecipient["type"] => {
  if (recipientType === RECIPIENT_TYPE.cc) {
    return "cc";
  }
  if (recipientType === RECIPIENT_TYPE.bcc) {
    return "bcc";
  }
  return "to";
};

/** Reads an 8-bit string property's bytes as text. */
type AnsiReader = (bytes: Uint8Array) => string;

const getString = (
  properties: Map<string, MsgProperty>,
  propertyId: string,
  readAnsi: AnsiReader,
): string | null => {
  const unicode = getProperty(
    properties,
    propertyId,
    PROPERTY_TYPE.unicodeString,
  );
  if (unicode) {
    return normalizeString(decodeUtf16(unicode.bytes));
  }

  const ansi = getProperty(properties, propertyId, PROPERTY_TYPE.ansiString);
  if (ansi) {
    return normalizeString(readAnsi(ansi.bytes));
  }

  return null;
};

const getBinaryText = (
  properties: Map<string, MsgProperty>,
  propertyId: string,
): string | null => {
  const property = getProperty(properties, propertyId, PROPERTY_TYPE.binary);
  if (!property) {
    return null;
  }
  return normalizeString(
    decodeDeclared(property.bytes, { contentType: null }).text,
  );
};

const getBinary = (
  properties: Map<string, MsgProperty>,
  propertyId: string,
): Uint8Array | null =>
  getProperty(properties, propertyId, PROPERTY_TYPE.binary)?.bytes ?? null;

const getInt32 = (
  properties: Map<string, MsgProperty>,
  propertyId: string,
): number | null => {
  const property = getProperty(properties, propertyId, PROPERTY_TYPE.int32);
  if (!property || property.bytes.byteLength < 4) {
    return null;
  }
  return dataViewFor(property.bytes).getInt32(0, true);
};

const getFileTime = (
  properties: Map<string, MsgProperty>,
  propertyId: string,
): string | null => {
  const property = getProperty(properties, propertyId, PROPERTY_TYPE.fileTime);
  if (!property || property.bytes.byteLength < 8) {
    return null;
  }

  const view = dataViewFor(property.bytes);
  const low = BigInt(view.getUint32(0, true));
  const high = BigInt(view.getUint32(4, true));
  const fileTime = high * UINT32_RANGE + low;
  if (fileTime === 0n) {
    return null;
  }

  const windowsEpochOffsetMs = 11_644_473_600_000n;
  const unixMs = fileTime / 10_000n - windowsEpochOffsetMs;
  return new Date(Number(unixMs)).toUTCString();
};

const decodeUtf16 = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString("utf16le");

/** Code pages outside the numbered Windows and ISO-8859 ranges. */
const CODE_PAGE_LABELS: ReadonlyMap<number, string> = new Map([
  [866, "ibm866"],
  [932, "shift_jis"],
  [936, "gbk"],
  [949, "euc-kr"],
  [950, "big5"],
  [20_866, "koi8-r"],
  [21_866, "koi8-u"],
  [65_001, "utf-8"],
]);

/** WHATWG labels of the Windows code page numbers a message can state. */
const codePageLabel = (codePage: number): string | null => {
  if (codePage === 874 || (codePage >= 1250 && codePage <= 1258)) {
    return `windows-${codePage}`;
  }
  if (codePage >= 28_591 && codePage <= 28_605) {
    return `iso-8859-${codePage - 28_590}`;
  }
  return CODE_PAGE_LABELS.get(codePage) ?? null;
};

/**
 * Reads 8-bit string properties in the code page the message states
 * (PR_MESSAGE_CODEPAGE, else PR_INTERNET_CPID); a message that states none,
 * or one the platform cannot decode, is read as the owner reads bytes that
 * declare no charset.
 */
const ansiReader = (rootProperties: Map<string, MsgProperty>): AnsiReader => {
  const codePage =
    getInt32(rootProperties, PROPERTY_ID.messageCodePage) ??
    getInt32(rootProperties, PROPERTY_ID.internetCodePage);
  const label = codePage === null ? null : codePageLabel(codePage);
  const contentType = label === null ? null : `text/plain; charset=${label}`;
  return (bytes) => decodeDeclared(bytes, { contentType }).text;
};

const normalizeString = (value: string): string | null => {
  const trimmed = value.replaceAll("\u0000", "").trim();
  return trimmed.length > 0 ? trimmed : null;
};

const dataViewFor = (bytes: Uint8Array): DataView =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** @throws {CompoundFileParseError} when the container is malformed or a limit is reached */
export const parseOutlookMsg = (
  fileBuffer: ArrayBuffer,
  streamBudget?: number,
): OutlookMsgEmail => {
  const compoundFile = unwrapParse(
    CompoundFile.parse(new Uint8Array(fileBuffer), streamBudget),
  );
  const indexed = indexMsgStreams(compoundFile);
  const rootProperties = collectProperties(compoundFile, indexed.rootStreams);
  const readAnsi = ansiReader(rootProperties);
  const recipients = readRecipients(compoundFile, indexed, readAnsi);
  const attachments = readAttachments(compoundFile, indexed, readAnsi);
  const rootString = (propertyId: string) =>
    getString(rootProperties, propertyId, readAnsi);

  return {
    subject: rootString(PROPERTY_ID.subject),
    fromName: rootString(PROPERTY_ID.senderName),
    fromEmail:
      rootString(PROPERTY_ID.senderSmtpAddress) ??
      rootString(PROPERTY_ID.senderEmail),
    to: recipients.filter((recipient) => recipient.type === "to"),
    cc: recipients.filter((recipient) => recipient.type === "cc"),
    bcc: recipients.filter((recipient) => recipient.type === "bcc"),
    date:
      getFileTime(rootProperties, PROPERTY_ID.messageDeliveryTime) ??
      getFileTime(rootProperties, PROPERTY_ID.clientSubmitTime),
    submittedAt: getFileTime(rootProperties, PROPERTY_ID.clientSubmitTime),
    messageId: rootString(PROPERTY_ID.internetMessageId),
    inReplyTo: rootString(PROPERTY_ID.inReplyToId),
    references: rootString(PROPERTY_ID.internetReferences),
    html:
      rootString(PROPERTY_ID.bodyHtml) ??
      getBinaryText(rootProperties, PROPERTY_ID.bodyHtml),
    text: rootString(PROPERTY_ID.body),
    attachments,
  };
};
