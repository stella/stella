import {
  AttachmentContentDisposition,
  AttachmentContentTransferEncoding,
  SendEmailCommand,
  SESv2Client,
} from "@aws-sdk/client-sesv2";
import type { Attachment } from "@aws-sdk/client-sesv2";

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
    async send({ from, to, subject, html, text, replyTo, inlineImages }) {
      const { MessageId } = await client.send(
        new SendEmailCommand({
          FromEmailAddress: from,
          Destination: { ToAddresses: [to] },
          ...(replyTo === undefined ? {} : { ReplyToAddresses: [replyTo] }),
          ...(config.configurationSetName && {
            ConfigurationSetName: config.configurationSetName,
          }),
          Content: {
            Simple: {
              Subject: { Data: subject, Charset: SES_CHARSET },
              Body: {
                Html: { Data: html, Charset: SES_CHARSET },
                Text: { Data: text, Charset: SES_CHARSET },
              },
              ...(inlineImages === undefined
                ? {}
                : {
                    Attachments: inlineImages.map(toSesInlineAttachment),
                  }),
            },
          },
        }),
      );
      return MessageId === undefined
        ? { type: "accepted_untracked" }
        : { type: "accepted", providerMessageId: MessageId };
    },
  };
};

/**
 * One inline image as an SES attachment. The transfer encoding is always
 * stated: SES writes an attachment without one as `7bit`, and binary bytes in
 * a 7bit part reach the recipient mangled, so the image never displays.
 */
export const toSesInlineAttachment = (image: InlineImage): Attachment => ({
  RawContent: image.content,
  FileName: image.filename,
  ContentType: image.contentType,
  ContentId: image.contentId,
  ContentDisposition: AttachmentContentDisposition.INLINE,
  ContentTransferEncoding: AttachmentContentTransferEncoding.BASE64,
});
