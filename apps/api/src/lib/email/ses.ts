import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import type { SendEmailCommandInput } from "@aws-sdk/client-sesv2";
import { panic } from "better-result";
import { createTransport } from "nodemailer";

import type { EmailTransport, InlineImage } from "@/api/lib/email/transport";
import { ConfigurationError } from "@/api/lib/errors/tagged-errors";

type SESTransportConfig = {
  region: string;
  /** Omit both to use the SDK default credential chain (IAM roles, env vars, etc.). */
  accessKeyId?: string;
  secretAccessKey?: string;
  /** Optional SES configuration set name to attach to every send. */
  configurationSetName?: string;
};

// oxlint-disable-next-line unicorn/text-encoding-identifier-case -- IANA-standard name required by AWS SES API
const SES_CHARSET = "UTF-8";

type SESMessageInput = Parameters<EmailTransport["send"]>[0];

type BuildRawInlineMessageOptions = Omit<SESMessageInput, "inlineImages"> & {
  inlineImages: readonly InlineImage[];
};

const buildRawInlineMessage = async ({
  from,
  to,
  subject,
  html,
  text,
  replyTo,
  inlineImages,
}: BuildRawInlineMessageOptions): Promise<Uint8Array> => {
  const transporter = createTransport({
    streamTransport: true,
    buffer: true,
    newline: "windows",
  });
  const info = await transporter.sendMail({
    from,
    to,
    subject,
    html,
    text,
    ...(replyTo === undefined ? {} : { replyTo }),
    attachments: inlineImages.map((image) => ({
      cid: image.contentId,
      filename: image.filename,
      contentType: image.contentType,
      contentDisposition: "inline" as const,
      content: Buffer.from(image.content),
    })),
  });
  if (!(info.message instanceof Uint8Array)) {
    return panic("Expected buffered MIME message from streamTransport");
  }
  return info.message;
};

type BuildSesSendEmailInputOptions = {
  message: SESMessageInput;
  configurationSetName?: string;
};

export const buildSesSendEmailInput = async ({
  message,
  configurationSetName,
}: BuildSesSendEmailInputOptions): Promise<SendEmailCommandInput> => {
  const { from, to, subject, html, text, replyTo, inlineImages } = message;
  const hasInlineImages = inlineImages !== undefined && inlineImages.length > 0;

  if (hasInlineImages) {
    // SESv2 Simple.Attachments wraps even INLINE parts in an outer
    // multipart/mixed sibling of multipart/alternative, causing Apple Mail to
    // render the image both at its cid: reference and again below the body.
    // Raw MIME nests inline parts inside multipart/related with text/html.
    const rawData = await buildRawInlineMessage({
      from,
      to,
      subject,
      html,
      text,
      ...(replyTo === undefined ? {} : { replyTo }),
      inlineImages,
    });
    return {
      FromEmailAddress: from,
      Destination: { ToAddresses: [to] },
      ...(configurationSetName && {
        ConfigurationSetName: configurationSetName,
      }),
      Content: {
        Raw: {
          Data: rawData,
        },
      },
    };
  }

  return {
    FromEmailAddress: from,
    Destination: { ToAddresses: [to] },
    ...(replyTo === undefined ? {} : { ReplyToAddresses: [replyTo] }),
    ...(configurationSetName && {
      ConfigurationSetName: configurationSetName,
    }),
    Content: {
      Simple: {
        Subject: { Data: subject, Charset: SES_CHARSET },
        Body: {
          Html: { Data: html, Charset: SES_CHARSET },
          Text: { Data: text, Charset: SES_CHARSET },
        },
      },
    },
  };
};

export const createSESTransport = (
  config: SESTransportConfig,
): EmailTransport => {
  if (
    (config.accessKeyId && !config.secretAccessKey) ||
    (!config.accessKeyId && config.secretAccessKey)
  ) {
    throw new ConfigurationError({
      message:
        "Both SES_ACCESS_KEY_ID and SES_SECRET_ACCESS_KEY must be set (or both omitted)",
    });
  }

  const client = new SESv2Client({
    region: config.region,
    ...(config.accessKeyId &&
      config.secretAccessKey && {
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
      }),
    requestHandler: {
      connectionTimeout: 10_000,
      requestTimeout: 10_000,
    },
  });

  return {
    async send(message) {
      const input = await buildSesSendEmailInput({
        message,
        ...(config.configurationSetName === undefined
          ? {}
          : { configurationSetName: config.configurationSetName }),
      });
      const { MessageId } = await client.send(new SendEmailCommand(input));
      return MessageId === undefined
        ? { type: "accepted_untracked" }
        : { type: "accepted", providerMessageId: MessageId };
    },
  };
};
