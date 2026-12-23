const BOUNDARY = "message-parts";
const BASE64_LINE = /.{1,76}/gu;
const CRLF = "\r\n";

type MailMessage = {
  from: string;
  to: string;
  subject: string;
  sentAt: Date;
  messageId: string;
  text: string;
  attachment: { fileName: string; mimeType: string; bytes: Buffer };
};

/** An email as a mail program saves it. */
export const mailMessage = ({
  from,
  to,
  subject,
  sentAt,
  messageId,
  text,
  attachment: { fileName, mimeType, bytes },
}: MailMessage) =>
  [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${sentAt.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${BOUNDARY}"`,
    "",
    `--${BOUNDARY}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    text,
    `--${BOUNDARY}`,
    `Content-Type: ${mimeType}; name="${fileName}"`,
    `Content-Disposition: attachment; filename="${fileName}"`,
    "Content-Transfer-Encoding: base64",
    "",
    ...(bytes.toString("base64").match(BASE64_LINE) ?? []),
    `--${BOUNDARY}--`,
    "",
  ].join(CRLF);
