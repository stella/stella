import {
  DeleteObjectCommand,
  GetObjectCommand,
  NoSuchKey,
  type S3Client,
} from "@aws-sdk/client-s3";
import { panic, Result, TaggedError } from "better-result";
import { Readable } from "node:stream";
import * as v from "valibot";

import { apiDateTimeSchema } from "@stll/api-contract/api-date";
import { declareFingerprintFields } from "@stll/errors";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import type { AttachmentScanVerdict } from "@/api/lib/email/inbound/acceptance";
import {
  type MailAuthentication,
  MailAuthenticationError,
  type MailAuthResult,
  mailboxDomain,
  type MailVerifier,
} from "@/api/lib/email/inbound/authentication";
import {
  type InboundAttempt,
  type InboundDeliveryStore,
  ingestInboundMail,
  recordOversizedInboundMail,
} from "@/api/lib/email/inbound/ingest";
import { INBOUND_MAIL_LIMITS } from "@/api/lib/email/inbound/limits";
import { parseOneMailbox } from "@/api/lib/email/inbound/message";
import { withTimeout } from "@/api/lib/with-timeout";

const SES_STATUS = ["PASS", "FAIL", "GRAY", "PROCESSING_FAILED"] as const;
const verdict = v.object({ status: v.picklist(SES_STATUS) });
const boundedString = v.pipe(v.string(), v.maxLength(1024));
// SES owns this extensible envelope. Strip fields we do not store, especially
// subjects, header snapshots, and provider-added diagnostic text. The author
// header is kept only to bind the DMARC verdict to the domain SES evaluated.
const sesDeliverySchema = v.object({
  notificationType: v.literal("Received"),
  mail: v.object({
    messageId: v.pipe(v.string(), v.regex(/^[a-zA-Z0-9-]{1,256}$/u)),
    source: boundedString,
    timestamp: apiDateTimeSchema,
    commonHeaders: v.optional(
      v.object({
        from: v.optional(v.pipe(v.array(boundedString), v.maxLength(2))),
      }),
    ),
  }),
  receipt: v.object({
    recipients: v.pipe(
      v.array(boundedString),
      v.minLength(1),
      v.maxLength(INBOUND_MAIL_LIMITS.recipients),
    ),
    action: v.object({
      type: v.literal("S3"),
      bucketName: boundedString,
      objectKey: boundedString,
    }),
    spfVerdict: verdict,
    dkimVerdict: verdict,
    dmarcVerdict: verdict,
    virusVerdict: verdict,
  }),
});

type SesStatus = (typeof SES_STATUS)[number];
const AUTH_RESULT = {
  PASS: "pass",
  FAIL: "fail",
  GRAY: "none",
  PROCESSING_FAILED: "temperror",
} as const satisfies Record<SesStatus, MailAuthResult>;
const SCAN_RESULT = {
  PASS: "pass",
  FAIL: "fail",
  GRAY: "inconclusive",
  PROCESSING_FAILED: "unavailable",
} as const satisfies Record<SesStatus, AttachmentScanVerdict>;

export class SesInboundError extends TaggedError("SesInboundError")<{
  message: string;
  reason:
    | "invalid-event"
    | "untrusted-object"
    | "message-too-large"
    | "object-unavailable"
    | "object-missing"
    | "object-delete-failed";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

type ReadSesObjectOptions = { key: string; signal: AbortSignal };
type SesObjectReader = (
  options: ReadSesObjectOptions,
) => Promise<Result<Uint8Array, SesInboundError>>;

type CreateSesReaderOptions = { client: S3Client; bucket: string };
export const createSesS3ObjectDeleter =
  ({ client, bucket }: CreateSesReaderOptions) =>
  async ({ key, signal }: ReadSesObjectOptions) => {
    // DeleteObject succeeds for an absent key, including a lost acknowledgement.
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal: signal,
    });
  };

export const createSesS3ObjectReader =
  ({ client, bucket }: CreateSesReaderOptions): SesObjectReader =>
  async ({ key, signal }) => {
    const object = await client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key }),
      { abortSignal: signal },
    );
    if (!object.Body) {
      return Result.err(
        new SesInboundError({
          message: "Inbound object is unavailable",
          reason: "object-unavailable",
        }),
      );
    }
    // A Node body is read as it is: `for await` takes it chunk by chunk and
    // `destroy()` releases it, so a web stream around it would add nothing.
    const stream =
      object.Body instanceof Readable
        ? object.Body
        : object.Body.transformToWebStream();
    const chunks: Uint8Array[] = [];
    let length = 0;
    if (
      object.ContentLength !== undefined &&
      object.ContentLength > INBOUND_MAIL_LIMITS.rawBytes
    ) {
      if (stream instanceof Readable) {
        stream.destroy();
      } else {
        await stream.cancel();
      }
      return Result.err(
        new SesInboundError({
          message: "Inbound message exceeds size limit",
          reason: "message-too-large",
        }),
      );
    }
    const read = await Result.tryPromise({
      try: async () => {
        for await (const chunk of stream) {
          if (!(chunk instanceof Uint8Array)) {
            return Result.err(
              new SesInboundError({
                message: "Inbound object has invalid byte chunks",
                reason: "object-unavailable",
              }),
            );
          }
          length += chunk.byteLength;
          if (length > INBOUND_MAIL_LIMITS.rawBytes) {
            return Result.err(
              new SesInboundError({
                message: "Inbound message exceeds size limit",
                reason: "message-too-large",
              }),
            );
          }
          chunks.push(chunk);
        }
        return Result.ok(undefined);
      },
      catch: () =>
        new SesInboundError({
          message: "Inbound object could not be read",
          reason: "object-unavailable",
        }),
    });
    if (read.isErr()) {
      return read;
    }
    if (read.value.isErr()) {
      return read.value;
    }
    const raw = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      raw.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return Result.ok(raw);
  };

type ReadSesDeliveryOptions = {
  event: unknown;
  bucket: string;
  keyPrefix: string;
  readObject: SesObjectReader;
};

// Call only after authenticating the queue/SNS transport and constraining its
// publisher. JSON structure and a bucket name cannot authenticate an event.
export const readSesInboundDelivery = async ({
  event,
  bucket,
  keyPrefix,
  readObject,
}: ReadSesDeliveryOptions) => {
  const parsed = v.safeParse(sesDeliverySchema, event);
  if (!parsed.success) {
    return Result.err(
      new SesInboundError({
        message: "Invalid inbound provider event",
        reason: "invalid-event",
      }),
    );
  }
  const { mail, receipt } = parsed.output;
  if (
    receipt.action.bucketName !== bucket ||
    receipt.action.objectKey !== `${keyPrefix}${mail.messageId}`
  ) {
    return Result.err(
      new SesInboundError({
        message: "Inbound object is outside configured source",
        reason: "untrusted-object",
      }),
    );
  }
  const metadata = {
    objectKey: receipt.action.objectKey,
    receivedAt: mail.timestamp,
    envelope: {
      mailFrom: mail.source,
      recipients: receipt.recipients,
      remoteIp: "",
      helo: "",
    },
  };
  const oversized = () =>
    Result.ok({
      status: "oversized" as const,
      ...metadata,
      // The bounded reader cannot hash the complete object. Provider identity
      // stays stable across retries without retaining object keys in drop logs.
      deliveryKey: hashSha256Hex(
        JSON.stringify(["ses", bucket, receipt.action.objectKey]),
      ),
    });
  const read = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async (signal) =>
          await readObject({ key: receipt.action.objectKey, signal }),
        {
          label: "inbound-object-read",
          timeoutMs: INBOUND_MAIL_LIMITS.providerTimeoutMs,
        },
      ),
    catch: (error) =>
      SesInboundError.is(error)
        ? error
        : new SesInboundError({
            message: "Inbound object could not be read",
            reason:
              error instanceof NoSuchKey
                ? "object-missing"
                : "object-unavailable",
          }),
  });
  if (read.isErr()) {
    return read.error.reason === "message-too-large" ? oversized() : read;
  }
  const object = read.value;
  if (object.isErr()) {
    return object.error.reason === "message-too-large" ? oversized() : object;
  }
  if (object.value.byteLength > INBOUND_MAIL_LIMITS.rawBytes) {
    return oversized();
  }
  // SES evaluates DMARC against its own reading of the From header. A parser
  // differential must not let its verdict for one domain authorise another.
  const providerFrom = mail.commonHeaders?.from;
  const providerAuthor =
    providerFrom?.length === 1
      ? parseOneMailbox(providerFrom.at(0) ?? "")
      : null;
  const providerDomain = providerAuthor && mailboxDomain(providerAuthor);
  const verify: MailVerifier = async ({ fromAddress }) => {
    const fromDomain = mailboxDomain(fromAddress);
    if (!fromDomain) {
      return await Promise.resolve(
        Result.err(
          new MailAuthenticationError({ message: "Invalid author domain" }),
        ),
      );
    }
    // A verdict for another domain is a permanent failure, not a retry.
    const verdictOf = ({ status }: { status: SesStatus }): MailAuthResult =>
      providerDomain === fromDomain ? AUTH_RESULT[status] : "fail";
    return await Promise.resolve(
      Result.ok({
        source: "provider",
        evidence: "provider-dmarc",
        fromDomain,
        spf: {
          result: verdictOf(receipt.spfVerdict),
          domain: null,
          alignment: "relaxed",
        },
        dkim: [
          {
            result: verdictOf(receipt.dkimVerdict),
            domain: null,
            alignment: "relaxed",
          },
        ],
        dmarc: verdictOf(receipt.dmarcVerdict),
      } satisfies MailAuthentication),
    );
  };
  return Result.ok({
    status: "received" as const,
    ...metadata,
    raw: object.value,
    scan: SCAN_RESULT[receipt.virusVerdict.status],
    verify,
  });
};

type ReceiveSesInboundMailOptions = ReadSesDeliveryOptions & {
  attempt: InboundAttempt;
  inboundDomain: string;
  persist: InboundDeliveryStore;
};

// The host authenticates the publisher and retains the source until success.
// Permanent size rejection is acknowledged only after its scoped drop commits.
export const receiveSesInboundMail = async ({
  attempt,
  inboundDomain,
  persist,
  ...source
}: ReceiveSesInboundMailOptions) => {
  const result = await readSesInboundDelivery(source);
  if (result.isErr()) {
    return result;
  }
  const delivery = result.value;
  switch (delivery.status) {
    case "oversized": {
      const ingested = await recordOversizedInboundMail({
        attempt,
        envelope: delivery.envelope,
        receivedAt: delivery.receivedAt,
        deliveryKey: delivery.deliveryKey,
        inboundDomain,
        persist,
      });
      if (ingested.isErr()) {
        return ingested;
      }
      return Result.ok({
        deliveries: ingested.value,
        objectKey: delivery.objectKey,
      });
    }
    case "received": {
      const ingested = await ingestInboundMail({
        attempt,
        raw: delivery.raw,
        envelope: delivery.envelope,
        receivedAt: delivery.receivedAt,
        verify: delivery.verify,
        scan: delivery.scan,
        inboundDomain,
        persist,
      });
      if (ingested.isErr()) {
        return ingested;
      }
      return Result.ok({
        deliveries: ingested.value,
        objectKey: delivery.objectKey,
      });
    }
    default:
      delivery satisfies never;
      return panic("Unhandled inbound source disposition");
  }
};

type ReceiveAndDeleteSesInboundMailOptions = ReceiveSesInboundMailOptions & {
  deleteObject: (options: ReadSesObjectOptions) => Promise<void>;
};

// SES stores the object before notification. Lifecycle retention is at least
// the queue/DLQ retention, so an absent object records a prior terminal delete.
// Every recipient's filing and attachment writes finish before deletion, and a
// message kept for any of them is not deleted.
export const receiveAndDeleteSesInboundMail = async ({
  deleteObject,
  ...source
}: ReceiveAndDeleteSesInboundMailOptions) => {
  const outcome = await receiveSesInboundMail(source);
  if (outcome.isErr()) {
    return outcome.error.reason === "object-missing"
      ? Result.ok([{ status: "already_completed" as const }])
      : outcome;
  }
  const { deliveries, objectKey } = outcome.value;
  // One recipient's matter still needs the message, so the source stays whole.
  if (deliveries.some(({ status }) => status === "kept")) {
    return Result.ok(deliveries);
  }
  const removed = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async (signal) => await deleteObject({ key: objectKey, signal }),
        {
          label: "inbound-object-delete",
          timeoutMs: INBOUND_MAIL_LIMITS.providerTimeoutMs,
        },
      ),
    catch: () =>
      new SesInboundError({
        message: "Inbound raw object could not be deleted",
        reason: "object-delete-failed",
      }),
  });
  return removed.isErr() ? removed : Result.ok(deliveries);
};
