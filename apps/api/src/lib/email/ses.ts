import { Result } from "better-result";
import { randomBytes } from "node:crypto";
import * as v from "valibot";

import { sendSignedAwsRequest } from "@/api/lib/aws/sigv4";
import {
  EMAIL_DELIVERY,
  listUnsubscribeHeaders,
} from "@/api/lib/email/transport";
import type { EmailTransport, InlineImage } from "@/api/lib/email/transport";
import { ConfigurationError } from "@/api/lib/errors/tagged-errors";

export type SesSendEmailInput = {
  FromEmailAddress: string;
  Destination: { ToAddresses: string[] };
  ReplyToAddresses?: string[];
  ConfigurationSetName?: string;
  Content: {
    Raw?: { Data: Uint8Array };
    Simple?: {
      Subject: { Data: string; Charset: string };
      Body: {
        Html: { Data: string; Charset: string };
        Text: { Data: string; Charset: string };
      };
      Headers?: { Name: string; Value: string }[];
    };
  };
};

/** Covers one message whole, its repeated attempts included. */
export const SES_REQUEST_TIMEOUT_MS = 10_000;
const SES_MAX_RESPONSE_BYTES = 64 * 1024;

const sesSendEmailResponseSchema = v.object({
  MessageId: v.optional(v.string()),
});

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
const CRLF = "\r\n";
const MIME_BASE64_LINE_LENGTH = 76;
// RFC 2047: each encoded-word is <= 75 chars (`=?UTF-8?B?` + base64 + `?=` = 12 + b64)
// and each folded Subject header line is <= 76 chars.
// First line: 9 (`Subject: `) + 12 + 52 (39 UTF-8 bytes) = 73 <= 76.
// Continuation: 1 (` `) + 12 + 60 (45 UTF-8 bytes) = 73 <= 76.
const FIRST_SUBJECT_WORD_MAX_BYTES = 39;
const CONTINUATION_SUBJECT_WORD_MAX_BYTES = 45;

const stripHeaderBreaks = (value: string): string =>
  value.replaceAll(/[\r\n]+/gu, " ").trim();

const escapeHeaderParam = (value: string): string =>
  stripHeaderBreaks(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"');

const formatSubjectHeader = (value: string): string => {
  const clean = stripHeaderBreaks(value);
  if (/^[\x20-\x7e]*$/u.test(clean)) {
    return `Subject: ${clean}`;
  }

  const words: string[] = [];
  let chunk = "";
  let chunkBytes = 0;
  let maxBytes = FIRST_SUBJECT_WORD_MAX_BYTES;

  for (const char of clean) {
    const charBytes = Buffer.byteLength(char, "utf-8");
    if (chunkBytes + charBytes > maxBytes && chunk.length > 0) {
      words.push(
        `=?UTF-8?B?${Buffer.from(chunk, "utf-8").toString("base64")}?=`,
      );
      chunk = char;
      chunkBytes = charBytes;
      maxBytes = CONTINUATION_SUBJECT_WORD_MAX_BYTES;
    } else {
      chunk += char;
      chunkBytes += charBytes;
    }
  }
  if (chunk.length > 0) {
    words.push(`=?UTF-8?B?${Buffer.from(chunk, "utf-8").toString("base64")}?=`);
  }

  return `Subject: ${words.join(`${CRLF} `)}`;
};

const wrapBase64 = (bytes: Uint8Array): string => {
  const encoded = bytes.toBase64();
  const lines: string[] = [];
  for (let i = 0; i < encoded.length; i += MIME_BASE64_LINE_LENGTH) {
    lines.push(encoded.slice(i, i + MIME_BASE64_LINE_LENGTH));
  }
  return lines.join(CRLF);
};

type SESMessageInput = Parameters<EmailTransport["send"]>[0];

type BuildRawInlineMessageOptions = Omit<SESMessageInput, "inlineImages"> & {
  inlineImages: readonly InlineImage[];
};

const buildRawInlineMessage = ({
  from,
  to,
  subject,
  html,
  text,
  replyTo,
  inlineImages,
  listUnsubscribeUrl,
}: BuildRawInlineMessageOptions): Uint8Array => {
  const altBoundary = `----stella-alt-${randomBytes(16).toString("hex")}`;
  const relBoundary = `----stella-rel-${randomBytes(16).toString("hex")}`;

  const headers = [
    `From: ${stripHeaderBreaks(from)}`,
    `To: ${stripHeaderBreaks(to)}`,
    ...(replyTo === undefined
      ? []
      : [`Reply-To: ${stripHeaderBreaks(replyTo)}`]),
    formatSubjectHeader(subject),
    ...listUnsubscribeHeaders(listUnsubscribeUrl).map(
      ({ name, value }) => `${name}: ${stripHeaderBreaks(value)}`,
    ),
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
  ];

  const inlineParts = inlineImages.map((image) => {
    const filename = escapeHeaderParam(image.filename);
    const contentId = stripHeaderBreaks(image.contentId).replaceAll(
      /[<>]/gu,
      "",
    );
    const contentType = stripHeaderBreaks(image.contentType);
    return [
      `--${relBoundary}`,
      `Content-Type: ${contentType}; name="${filename}"`,
      `Content-ID: <${contentId}>`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: inline; filename="${filename}"`,
      "",
      wrapBase64(image.content),
    ].join(CRLF);
  });

  const mime = [
    ...headers,
    "",
    `--${altBoundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(text, "utf-8")),
    `--${altBoundary}`,
    `Content-Type: multipart/related; type="text/html"; boundary="${relBoundary}"`,
    "",
    `--${relBoundary}`,
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(html, "utf-8")),
    ...inlineParts,
    `--${relBoundary}--`,
    `--${altBoundary}--`,
    "",
  ].join(CRLF);

  return Buffer.from(mime, "utf-8");
};

type BuildSesSendEmailInputOptions = {
  message: SESMessageInput;
  configurationSetName?: string;
};

export const buildSesSendEmailInput = ({
  message,
  configurationSetName,
}: BuildSesSendEmailInputOptions): SesSendEmailInput => {
  const {
    from,
    to,
    subject,
    html,
    text,
    replyTo,
    inlineImages,
    listUnsubscribeUrl,
  } = message;
  const headers = listUnsubscribeHeaders(listUnsubscribeUrl);
  const hasInlineImages = inlineImages !== undefined && inlineImages.length > 0;

  if (hasInlineImages) {
    // SESv2 Simple.Attachments wraps even INLINE parts in an outer
    // multipart/mixed sibling of multipart/alternative, causing Apple Mail to
    // render the image both at its cid: reference and again below the body.
    // Raw MIME nests inline parts inside multipart/related with text/html.
    const rawData = buildRawInlineMessage({
      from,
      to,
      subject,
      html,
      text,
      ...(replyTo === undefined ? {} : { replyTo }),
      inlineImages,
      ...(listUnsubscribeUrl === undefined ? {} : { listUnsubscribeUrl }),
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
        ...(headers.length === 0
          ? {}
          : {
              Headers: headers.map(({ name, value }) => ({
                Name: name,
                Value: value,
              })),
            }),
      },
    },
  };
};

/** Serializes a SESv2 SendEmail request body (base64-encoding `Content.Raw.Data`). */
export const serializeSesSendEmailBody = (input: SesSendEmailInput): string =>
  JSON.stringify({
    FromEmailAddress: input.FromEmailAddress,
    Destination: input.Destination,
    ...(input.ReplyToAddresses === undefined
      ? {}
      : { ReplyToAddresses: input.ReplyToAddresses }),
    ...(input.ConfigurationSetName === undefined
      ? {}
      : { ConfigurationSetName: input.ConfigurationSetName }),
    Content:
      input.Content.Raw === undefined
        ? { Simple: input.Content.Simple }
        : { Raw: { Data: input.Content.Raw.Data.toBase64() } },
  });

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

  const credentials =
    config.accessKeyId && config.secretAccessKey
      ? {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        }
      : undefined;
  const endpoint = `https://email.${config.region}.amazonaws.com/v2/email/outbound-emails`;

  return {
    async send(message) {
      const input = buildSesSendEmailInput({
        message,
        ...(config.configurationSetName === undefined
          ? {}
          : { configurationSetName: config.configurationSetName }),
      });
      const response = await sendSignedAwsRequest({
        method: "POST",
        url: endpoint,
        region: config.region,
        service: "ses",
        headers: { "content-type": "application/json" },
        body: serializeSesSendEmailBody(input),
        maxBytes: SES_MAX_RESPONSE_BYTES,
        // SendEmail takes no idempotency key, so a connection lost after SES
        // accepted the message delivers a second copy. That is acceptable by
        // default: a repeated sign-in code or notice is harmless, a missing
        // one is not, and the AWS SDK repeats this request too. One that uses
        // up the timeout is not repeated.
        retry:
          message.delivery === EMAIL_DELIVERY.AT_MOST_ONCE
            ? "none"
            : "transient",
        timeoutMs: SES_REQUEST_TIMEOUT_MS,
        credentials,
      });
      if (response.isErr()) {
        return await Promise.reject(response.error);
      }

      const decoded = Result.try((): unknown =>
        JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(response.value.body),
        ),
      );
      if (decoded.isErr()) {
        return { type: "accepted_untracked" };
      }
      const parsed = v.safeParse(sesSendEmailResponseSchema, decoded.value);
      const messageId = parsed.success ? parsed.output.MessageId : undefined;
      return messageId === undefined
        ? { type: "accepted_untracked" }
        : { type: "accepted", providerMessageId: messageId };
    },
  };
};
