import type { AttachmentDownloadResult, MailSnapshot } from "@/types";

const FALLBACK_SENDER = "unknown@sender.invalid";
const CRLF = "\r\n";
const BASE64_LINE_WIDTH = 76;

const sanitizeHeaderValue = (value: string): string =>
  value.replace(/[\r\n]+/gu, " ").trim();

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return btoa(binary);
};

const encodeHeaderWord = (value: string): string => {
  const clean = sanitizeHeaderValue(value);
  if (/^[\t\x20-\x7e]*$/u.test(clean) && !clean.includes("=?")) {
    return clean;
  }
  return `=?UTF-8?B?${bytesToBase64(new TextEncoder().encode(clean))}?=`;
};

const formatMailbox = ({
  email,
  name,
}: {
  email: string;
  name?: string | null;
}): string => {
  const cleanEmail = sanitizeHeaderValue(email);
  if (!name) {
    return `<${cleanEmail}>`;
  }
  const cleanName = sanitizeHeaderValue(name);
  const formattedName =
    /^[\t\x20-\x7e]*$/u.test(cleanName) && !cleanName.includes("=?")
      ? `"${cleanName.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
      : encodeHeaderWord(cleanName);
  return `${formattedName} <${cleanEmail}>`;
};

const wrapBase64 = (encoded: string): string => {
  const lines: string[] = [];
  for (let offset = 0; offset < encoded.length; offset += BASE64_LINE_WIDTH) {
    lines.push(encoded.slice(offset, offset + BASE64_LINE_WIDTH));
  }
  return lines.join(CRLF);
};

const normalizeCrlf = (text: string): string =>
  text.replace(/\r?\n/gu, () => CRLF);

const escapeParam = (value: string): string =>
  sanitizeHeaderValue(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"');

const buildBodyPart = (snapshot: MailSnapshot): string => {
  const textPart = [
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    normalizeCrlf(snapshot.bodyText),
  ].join(CRLF);

  if (snapshot.bodyHtml.trim().length === 0) {
    return textPart;
  }

  const altBoundary = `alt_${crypto.randomUUID().replaceAll("-", "")}`;
  const htmlPart = [
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    normalizeCrlf(snapshot.bodyHtml),
  ].join(CRLF);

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
  const sender = snapshot.from ?? {
    email: snapshot.userEmail ?? FALLBACK_SENDER,
  };
  const headers: string[] = [];
  if (snapshot.sentAt) {
    headers.push(`Date: ${new Date(snapshot.sentAt).toUTCString()}`);
  }
  headers.push(`From: ${formatMailbox(sender)}`);

  if (snapshot.to.length > 0) {
    headers.push(`To: ${snapshot.to.map(formatMailbox).join(", ")}`);
  }
  if (snapshot.cc.length > 0) {
    headers.push(`Cc: ${snapshot.cc.map(formatMailbox).join(", ")}`);
  }
  if (snapshot.bcc.length > 0) {
    headers.push(`Bcc: ${snapshot.bcc.map(formatMailbox).join(", ")}`);
  }

  headers.push(
    `Subject: ${encodeHeaderWord(snapshot.subject || "(No subject)")}`,
  );
  if (snapshot.internetMessageId) {
    headers.push(
      `Message-ID: ${sanitizeHeaderValue(snapshot.internetMessageId)}`,
    );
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
  let raw: string;
  if (encodedAttachments.length === 0) {
    raw = `${headers.join(CRLF)}${CRLF}${bodyPart}${CRLF}`;
  } else {
    const mixedBoundary = `mix_${crypto.randomUUID().replaceAll("-", "")}`;
    const attachmentParts = encodedAttachments.map(({ data, file }) => {
      const safeName = escapeParam(file.name);
      const contentType = sanitizeHeaderValue(
        file.type || "application/octet-stream",
      );
      return [
        `--${mixedBoundary}`,
        `Content-Type: ${contentType}; name="${safeName}"`,
        `Content-Disposition: attachment; filename="${safeName}"`,
        "Content-Transfer-Encoding: base64",
        "",
        data,
      ].join(CRLF);
    });
    raw = [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
      "",
      `--${mixedBoundary}`,
      bodyPart,
      ...attachmentParts,
      `--${mixedBoundary}--`,
      "",
    ].join(CRLF);
  }

  return new File([raw], emlFileName(snapshot.subject), {
    type: "message/rfc822",
  });
};
