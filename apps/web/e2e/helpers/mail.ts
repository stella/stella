import { writeFile } from "node:fs/promises";
import * as v from "valibot";

import { runApiScript } from "./api-script";

const INTAKE_TIMEOUT_MS = 60_000;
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
} & (
  | { attachment: { fileName: string; mimeType: string; bytes: Buffer } }
  /** Another message, forwarded as an attachment. */
  | { forwards: string }
);

const attachedPart = (message: MailMessage) => {
  if ("forwards" in message) {
    return [
      "Content-Type: message/rfc822",
      'Content-Disposition: attachment; filename="original.eml"',
      "",
      message.forwards,
    ];
  }
  const { fileName, mimeType, bytes } = message.attachment;
  return [
    `Content-Type: ${mimeType}; name="${fileName}"`,
    `Content-Disposition: attachment; filename="${fileName}"`,
    "Content-Transfer-Encoding: base64",
    "",
    ...(bytes.toString("base64").match(BASE64_LINE) ?? []),
  ];
};

/** An email as a mail program saves or sends it. */
export const mailMessage = (message: MailMessage) => {
  // Each nesting level needs a boundary of its own.
  const boundary = "forwards" in message ? `${BOUNDARY}-outer` : BOUNDARY;
  return [
    `From: ${message.from}`,
    `To: ${message.to}`,
    `Subject: ${message.subject}`,
    `Date: ${message.sentAt.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${message.messageId}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    message.text,
    `--${boundary}`,
    ...attachedPart(message),
    `--${boundary}--`,
    "",
  ].join(CRLF);
};

const outcomesSchema = v.array(
  v.variant("status", [
    v.object({
      status: v.picklist(["filed", "duplicate"]),
      correspondenceId: v.string(),
    }),
    v.object({ status: v.literal("dropped"), reason: v.string() }),
  ]),
);

type DeliverMailOptions = {
  /** Where the raw message is written first. */
  file: string;
  raw: string;
  sender: string;
  recipient: string;
  remoteIp: string;
  dnsServer: string;
};

/**
 * Hands a raw message to the program that takes mail in, as the mail provider
 * would, and returns what became of it.
 */
export const deliverMail = async ({
  file,
  raw,
  sender,
  recipient,
  remoteIp,
  dnsServer,
}: DeliverMailOptions) => {
  await writeFile(file, raw);
  const stdout = await runApiScript(
    "ingest-mail.ts",
    [
      ...["--file", file],
      ...["--mail-from", sender],
      ...["--rcpt-to", recipient],
      ...["--remote-ip", remoteIp],
      ...["--helo", "smtp.example.test"],
      ...["--inbound-domain", recipient.slice(recipient.indexOf("@") + 1)],
      ...["--virus-verdict", "pass"],
      ...["--dns-server", dnsServer],
    ],
    { timeoutMs: INTAKE_TIMEOUT_MS },
  );
  // The outcome is the last line; the log may stand before it.
  const outcome: unknown = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  return v.parse(outcomesSchema, outcome);
};
