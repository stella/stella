import type { AttachmentDownloadResult, MailSnapshot } from "@/types";

const FALLBACK_SENDER = "unknown@sender.invalid";
const CRLF = "\r\n";
const BASE64_LINE_WIDTH = 76;
const QUOTED_PRINTABLE_MAX_LINE = 76;
// RFC 2047 limits each encoded-word to 75 octets: "=?UTF-8?B?" (10) +
// base64(<=45 bytes -> <=60 chars) + "?=" (2) = at most 72 octets.
const RFC2047_MAX_CHUNK_BYTES = 45;
const RFC2231_SEGMENT_MAX_LENGTH = 55;
const ASCII_HEADER_MAX_LENGTH = 78;
const ASCII_PARAM_MAX_LENGTH = 60;

const utf8Encoder = new TextEncoder();

const sanitizeHeaderValue = (value: string): string =>
  value.replace(/[\r\n]+/gu, " ").trim();

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary);
};

const encodeRfc2047 = (value: string): string => {
  const words: string[] = [];
  const chunk: number[] = [];

  const flush = (): void => {
    if (chunk.length === 0) {
      return;
    }
    words.push(`=?UTF-8?B?${bytesToBase64(Uint8Array.from(chunk))}?=`);
    chunk.length = 0;
  };

  for (const char of value) {
    const encoded = utf8Encoder.encode(char);
    if (chunk.length + encoded.length > RFC2047_MAX_CHUNK_BYTES) {
      flush();
    }
    for (const byte of encoded) {
      chunk.push(byte);
    }
  }
  flush();

  return words.join(`${CRLF} `);
};

const isPlainAsciiHeader = (value: string): boolean =>
  /^[\t\x20-\x7e]*$/u.test(value) && !value.includes("=?");

const encodeHeaderWord = (value: string): string => {
  const clean = sanitizeHeaderValue(value);
  if (clean.length === 0) {
    return "";
  }
  if (isPlainAsciiHeader(clean) && clean.length <= ASCII_HEADER_MAX_LENGTH) {
    return clean;
  }
  return encodeRfc2047(clean);
};

const escapeQuotedString = (value: string): string =>
  value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');

const MAX_EMAIL_LENGTH = 254;
const MAX_MEDIA_TYPE_LENGTH = 255;

// An unquoted address, optionally in its angle brackets. Some providers issue
// addresses with repeated or trailing dots, so those are carried as they are.
// Anything else is kept in the display name, never repaired into another
// address.
const HEADER_ADDRESS = /^(?:<(?<wrapped>[^<>]+)>|(?<bare>[^<>]+))$/u;
const UNQUOTED_ADDRESS = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9._-]+$/u;

const parseEmailAddress = (
  value: string,
): { address: string; fellBack: boolean } => {
  const groups = HEADER_ADDRESS.exec(value.trim())?.groups;
  const address = groups?.["wrapped"] ?? groups?.["bare"] ?? "";
  if (
    address.length > MAX_EMAIL_LENGTH ||
    address.includes("=?") ||
    !UNQUOTED_ADDRESS.test(address)
  ) {
    return { address: FALLBACK_SENDER, fellBack: true };
  }
  return { address, fellBack: false };
};

const formatMailbox = ({
  email,
  name,
}: {
  email: string;
  name?: string | null;
}): string => {
  const { address: cleanEmail, fellBack } = parseEmailAddress(email);
  const explicitName = name ? sanitizeHeaderValue(name) : "";
  // The message is evidence: an address the header cannot carry stays readable
  // in the display name.
  const original = fellBack ? sanitizeHeaderValue(email) : "";
  const cleanName =
    explicitName && original
      ? `${explicitName} (${original})`
      : explicitName || original;
  if (cleanName.length === 0) {
    return `<${cleanEmail}>`;
  }
  if (
    isPlainAsciiHeader(cleanName) &&
    cleanName.length <= ASCII_PARAM_MAX_LENGTH
  ) {
    return `"${escapeQuotedString(cleanName)}" <${cleanEmail}>`;
  }
  return `${encodeRfc2047(cleanName)} <${cleanEmail}>`;
};

const wrapBase64 = (encoded: string): string => {
  const lines: string[] = [];
  for (let offset = 0; offset < encoded.length; offset += BASE64_LINE_WIDTH) {
    lines.push(encoded.slice(offset, offset + BASE64_LINE_WIDTH));
  }
  return lines.join(CRLF);
};

const encodeQuotedPrintable = (text: string): string => {
  const normalized = text.replace(/\r\n|\r|\n/gu, () => CRLF);
  const outputLines: string[] = [];

  for (const line of normalized.split(CRLF)) {
    const bytes = utf8Encoder.encode(line);
    let current = "";
    for (let index = 0; index < bytes.length; index += 1) {
      const byte = bytes[index] ?? 0;
      const isLast = index === bytes.length - 1;
      let token: string;
      if (byte === 0x20 || byte === 0x09) {
        token = isLast
          ? `=${byte.toString(16).toUpperCase().padStart(2, "0")}`
          : String.fromCodePoint(byte);
      } else if (
        (byte >= 0x21 && byte <= 0x3c) ||
        (byte >= 0x3e && byte <= 0x7e)
      ) {
        token = String.fromCodePoint(byte);
      } else {
        token = `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      }

      if (current.length + token.length > QUOTED_PRINTABLE_MAX_LINE - 1) {
        outputLines.push(`${current}=`);
        current = token;
      } else {
        current += token;
      }
    }
    outputLines.push(current);
  }

  return outputLines.join(CRLF);
};

const RFC2231_ATTR_CHAR = /^[A-Za-z0-9!#$&+\-.^_`|~]$/u;

const encodeRfc2231Param = (paramName: string, rawValue: string): string => {
  const clean = sanitizeHeaderValue(rawValue);
  if (
    /^[\x20-\x7e]*$/u.test(clean) &&
    !clean.includes("=?") &&
    clean.length <= ASCII_PARAM_MAX_LENGTH
  ) {
    return `${paramName}="${escapeQuotedString(clean)}"`;
  }

  const bytes = utf8Encoder.encode(clean);
  const segments: string[] = [];
  let current = "";
  for (const byte of bytes) {
    const ch = String.fromCodePoint(byte);
    const token = RFC2231_ATTR_CHAR.test(ch)
      ? ch
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    if (current.length + token.length > RFC2231_SEGMENT_MAX_LENGTH) {
      segments.push(current);
      current = token;
    } else {
      current += token;
    }
  }
  if (current.length > 0 || segments.length === 0) {
    segments.push(current);
  }

  const rfc2047Param = `${paramName}="${encodeRfc2047(clean)}"`;

  if (segments.length === 1) {
    return `${rfc2047Param};${CRLF} ${paramName}*=UTF-8''${segments[0] ?? ""}`;
  }

  const parts = segments.map((segment, index) =>
    index === 0
      ? `${paramName}*0*=UTF-8''${segment}`
      : `${paramName}*${index}*=${segment}`,
  );
  return `${rfc2047Param};${CRLF} ${parts.join(`;${CRLF} `)}`;
};

const sanitizeMediaType = (value: string): string => {
  const clean = sanitizeHeaderValue(value).split(";")[0]?.trim() ?? "";
  return clean.length <= MAX_MEDIA_TYPE_LENGTH &&
    /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u.test(clean)
    ? clean
    : "application/octet-stream";
};

const uniqueBoundary = (prefix: string, avoid: string): string => {
  let boundary: string;
  do {
    boundary = `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
  } while (avoid.includes(boundary));
  return boundary;
};

const buildBodyPart = (snapshot: MailSnapshot): string => {
  const encodedText = encodeQuotedPrintable(snapshot.bodyText);
  const textPart = [
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    encodedText,
  ].join(CRLF);

  if (snapshot.bodyHtml.trim().length === 0) {
    return textPart;
  }

  const encodedHtml = encodeQuotedPrintable(snapshot.bodyHtml);
  const htmlPart = [
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    encodedHtml,
  ].join(CRLF);

  const altBoundary = uniqueBoundary("alt", `${encodedText}\n${encodedHtml}`);

  return [
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    "",
    `--${altBoundary}`,
    textPart,
    `--${altBoundary}`,
    htmlPart,
    `--${altBoundary}--`,
  ].join(CRLF);
};

export const emlFileName = (subject: string): string => {
  const base = subject
    .replace(/[^\p{L}\p{N}\-_. ]/gu, "_")
    .trim()
    .slice(0, 200);
  return `${base || "email"}.eml`;
};

/**
 * Rebuild the message as a single RFC 822 `.eml` file from the snapshot plus
 * its downloaded attachments. Used where Outlook cannot hand over the stored
 * MIME (compose drafts, hosts before Mailbox 1.14); the stored MIME is
 * preferred because it keeps every header and inline part. Only the message
 * the person chose to file leaves the mailbox.
 */
export const buildEmlFile = async ({
  snapshot,
  attachments,
}: {
  snapshot: MailSnapshot;
  attachments: AttachmentDownloadResult[];
}): Promise<File> => {
  const fallbackEmail =
    snapshot.userEmail && snapshot.userEmail.trim().length > 0
      ? snapshot.userEmail
      : FALLBACK_SENDER;
  const sender = snapshot.from ?? { email: fallbackEmail };
  const headers: string[] = [];
  if (snapshot.sentAt) {
    const parsedDate = new Date(snapshot.sentAt);
    if (!Number.isNaN(parsedDate.getTime())) {
      headers.push(`Date: ${parsedDate.toUTCString()}`);
    }
  }
  headers.push(`From: ${formatMailbox(sender)}`);

  if (snapshot.to.length > 0) {
    headers.push(`To: ${snapshot.to.map(formatMailbox).join(`,${CRLF} `)}`);
  }
  if (snapshot.cc.length > 0) {
    headers.push(`Cc: ${snapshot.cc.map(formatMailbox).join(`,${CRLF} `)}`);
  }
  if (snapshot.bcc.length > 0) {
    headers.push(`Bcc: ${snapshot.bcc.map(formatMailbox).join(`,${CRLF} `)}`);
  }

  const cleanSubject = sanitizeHeaderValue(snapshot.subject);
  headers.push(`Subject: ${encodeHeaderWord(cleanSubject || "(No subject)")}`);
  if (snapshot.internetMessageId) {
    const cleanMessageId = sanitizeHeaderValue(snapshot.internetMessageId);
    if (
      cleanMessageId.length > 0 &&
      cleanMessageId.length <= 900 &&
      /^[\x20-\x7e]+$/u.test(cleanMessageId)
    ) {
      headers.push(`Message-ID: ${cleanMessageId}`);
    }
  }
  headers.push("MIME-Version: 1.0");

  const encodedAttachments = await Promise.all(
    attachments
      .filter((attachment) => attachment.type === "downloaded")
      .map(async ({ file }) => ({
        data: wrapBase64(
          bytesToBase64(new Uint8Array(await file.arrayBuffer())),
        ),
        file,
      })),
  );

  const bodyPart = buildBodyPart(snapshot);
  let parts: string[];
  if (encodedAttachments.length === 0) {
    parts = [headers.join(CRLF), CRLF, bodyPart];
  } else {
    // The boundary contains "_", which base64 never emits, so checking
    // bodyPart alone guarantees no collision with attachment payloads.
    const mixedBoundary = uniqueBoundary("mix", bodyPart);
    parts = [
      headers.join(CRLF),
      CRLF,
      `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
      CRLF,
      CRLF,
      `--${mixedBoundary}`,
      CRLF,
      bodyPart,
      CRLF,
    ];
    for (const { data, file } of encodedAttachments) {
      const contentType = sanitizeMediaType(file.type);
      parts.push(
        `--${mixedBoundary}`,
        CRLF,
        `Content-Type: ${contentType}; ${encodeRfc2231Param("name", file.name)}`,
        CRLF,
        `Content-Disposition: attachment; ${encodeRfc2231Param("filename", file.name)}`,
        CRLF,
        "Content-Transfer-Encoding: base64",
        CRLF,
        CRLF,
        data,
        CRLF,
      );
    }
    parts.push(`--${mixedBoundary}--`, CRLF);
  }

  return new File(parts, emlFileName(snapshot.subject), {
    type: "message/rfc822",
  });
};
