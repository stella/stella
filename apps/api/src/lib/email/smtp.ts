import { createTransport } from "nodemailer";

import { listUnsubscribeHeaders } from "@/api/lib/email/transport";
import type { EmailTransport } from "@/api/lib/email/transport";
import { ConfigurationError } from "@/api/lib/errors/tagged-errors";

const SMTP_TIMEOUT_MS = 10_000;

/** The replies one message waits for once connected, at the most. */
const SMTP_REPLIES = [
  "EHLO",
  "STARTTLS",
  "EHLO over TLS",
  "AUTH",
  "username",
  "password",
  "MAIL FROM",
  "RCPT TO",
  "DATA",
  "message",
] as const;

/**
 * The longest one message can take. The connection timeout covers the DNS
 * lookup and every address tried; the socket timeout then allows each reply.
 */
export const SMTP_SEND_MAX_MS = SMTP_TIMEOUT_MS * (1 + SMTP_REPLIES.length);

type SMTPTransportConfig = {
  host: string;
  port: number;
  /** Omit for unauthenticated relays (e.g. MailHog in dev). */
  username?: string;
  password?: string;
  /**
   * Require TLS (STARTTLS on 587, implicit on 465).
   * When true, nodemailer will fail instead of falling
   * back to plaintext. Defaults to false for dev relays.
   */
  requireTLS?: boolean;
};

export const createSMTPTransport = (
  config: SMTPTransportConfig,
): EmailTransport => {
  if (
    (config.username && !config.password) ||
    (!config.username && config.password)
  ) {
    throw new ConfigurationError({
      message:
        "Both SMTP_USERNAME and SMTP_PASSWORD must be set (or both omitted)",
    });
  }

  const implicitTLS = config.port === 465;

  const transporter = createTransport({
    host: config.host,
    port: config.port,
    secure: implicitTLS,
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
    ...(!implicitTLS && config.requireTLS && { requireTLS: true }),
    ...(config.username && config.password
      ? {
          auth: {
            user: config.username,
            pass: config.password,
          },
        }
      : {}),
  });

  return {
    async send({
      from,
      to,
      subject,
      html,
      text,
      replyTo,
      inlineImages,
      listUnsubscribeUrl,
    }) {
      const headers = listUnsubscribeHeaders(listUnsubscribeUrl);
      await transporter.sendMail({
        from,
        to,
        subject,
        html,
        text,
        ...(replyTo === undefined ? {} : { replyTo }),
        ...(headers.length === 0
          ? {}
          : {
              headers: Object.fromEntries(
                headers.map(({ name, value }) => [name, value]),
              ),
            }),
        ...(inlineImages === undefined
          ? {}
          : {
              attachments: inlineImages.map((image) => ({
                cid: image.contentId,
                filename: image.filename,
                contentType: image.contentType,
                contentDisposition: "inline" as const,
                content: Buffer.from(image.content),
              })),
            }),
      });
      // A relay's message id is not the one provider delivery events carry.
      return { type: "accepted_untracked" };
    },
  };
};
