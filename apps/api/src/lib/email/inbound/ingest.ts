import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import { apiDateTimeSchema } from "@stll/api-contract/api-date";
import type {
  CorrespondenceAuthenticatedSender,
  CorrespondenceAuthentication,
  CorrespondenceAuthResult,
  CorrespondenceDropReason,
  CorrespondenceProvenance,
  ParsedCorrespondence,
} from "@stll/api-contract/correspondence";
import { declareFingerprintFields } from "@stll/errors";
import { createSha256 } from "@stll/sha256/bun";

import { deliveredCorrespondenceKey } from "@/api/lib/email/correspondence/uploaded-content";
import type { AttachmentScanVerdict } from "@/api/lib/email/inbound/acceptance";
import { parseInboundAddressToken } from "@/api/lib/email/inbound/address";
import {
  hasAlignedAuthentication,
  type MailAuthentication,
  type MailAuthResult,
  type MailEnvelope,
  type MailVerifier,
  verifyOriginalSignature,
} from "@/api/lib/email/inbound/authentication";
import { INBOUND_MAIL_LIMITS } from "@/api/lib/email/inbound/limits";
import {
  correspondenceFromMessage,
  type InboundAttachment,
  type InboundMessageErrorReason,
  type InboundRefusal,
  type ParsedInboundMessage,
  parseInboundMessage,
} from "@/api/lib/email/inbound/message";
import type { SanitizedFileName } from "@/api/lib/sanitize-filename";

const AUTH_PROJECTION = {
  pass: "pass",
  fail: "fail",
  none: "none",
  neutral: "fail",
  softfail: "fail",
  temperror: "unknown",
  permerror: "fail",
} as const satisfies Record<MailAuthResult, CorrespondenceAuthResult>;
export const PARSE_DROP_REASON = {
  invalidMime: "malformed_message",
  invalidFrom: "malformed_message",
  rawTooLarge: "message_too_large",
  headersTooLarge: "message_too_large",
  bodyTooLarge: "message_too_large",
  tooManyRecipients: "message_too_large",
  tooManyAttachments: "attachment_rejected",
  attachmentTooLarge: "attachment_rejected",
  unsafeAttachment: "attachment_rejected",
} as const satisfies Record<
  InboundMessageErrorReason,
  CorrespondenceDropReason
>;

const deliveryMetadataSchema = v.strictObject({
  receivedAt: apiDateTimeSchema,
  envelope: v.strictObject({
    mailFrom: v.pipe(v.string(), v.maxLength(1024)),
    recipients: v.pipe(
      v.array(v.pipe(v.string(), v.maxLength(1024))),
      v.minLength(1),
      v.maxLength(INBOUND_MAIL_LIMITS.recipients),
    ),
    remoteIp: v.pipe(v.string(), v.maxLength(64)),
    helo: v.pipe(v.string(), v.maxLength(253)),
  }),
});

class InboundIngestError extends TaggedError("InboundIngestError")<{
  message: string;
  reason:
    | "invalid-envelope"
    | "verification-unavailable"
    | "scan-unavailable"
    | "persistence-unavailable";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

/** Why an email itself was refused, as opposed to a check that gave no answer. */
type InboundRefusalReason = Exclude<
  CorrespondenceDropReason,
  "check_unavailable"
>;

/** An email whose sender passed authentication and that is not to be filed. */
type UnfiledDelivery = {
  sender: string;
  attachmentName: SanitizedFileName | null;
  authentication: MailAuthentication;
  /** The key its record has if an earlier attempt filed it; null if unread. */
  recordKey: string | null;
};

/**
 * `drop` names a sender nothing vouches for, or none. `refused` passed
 * authentication: the store may tell its sender once it knows the member.
 * `unverified` and `unchecked` are no judgement of the email: a check gave no
 * answer, of its sender or of what it holds.
 */
type ClassifiedDelivery =
  | { status: "drop"; sender: string | null; reason: InboundRefusalReason }
  | { status: "unverified"; sender: string }
  | ({ status: "refused"; reason: InboundRefusalReason } & UnfiledDelivery)
  | ({ status: "unchecked" } & UnfiledDelivery)
  | ({
      status: "candidate";
      sender: string;
      authentication: MailAuthentication;
      /** The key of a record that exists only once this email is filed. */
      recordKey: string;
      /** What a forwarder sent with the original, a record of its own. */
      covering: DeliveredMessage | null;
    } & DeliveredMessage);

type DeliveredMessage = {
  message: Extract<ParsedCorrespondence, { source: "delivery" }>;
  attachments: InboundAttachment[];
};

/**
 * Whether the transport will offer the message again by itself. On its `last`
 * attempt a check that is still unavailable is listed as `check_unavailable`
 * and the message kept, where an earlier one returns an error and waits.
 */
export type InboundAttempt = "retryable" | "last";

export type PersistInboundDeliveryOptions = {
  attempt: InboundAttempt;
  token: string;
  deliveryKey: string;
  receivedAt: string;
  delivery: ClassifiedDelivery;
};

/**
 * `kept` settles nothing: the transport retains the message and its source for
 * repair. Every other outcome lets it delete both.
 */
export type InboundDeliveryOutcome =
  | { status: "filed" | "duplicate"; correspondenceId: string }
  | { status: "dropped"; reason: InboundRefusalReason }
  | { status: "kept" };

export class InboundPersistenceError extends TaggedError(
  "InboundPersistenceError",
)<{
  message: string;
  cause?: unknown;
}> {}

// The store owns the transaction: it resolves the token, locks the decisive
// address/member/approval rows, and rechecks current authority before filing.
export type InboundDeliveryStore = (
  options: PersistInboundDeliveryOptions,
) => Promise<Result<InboundDeliveryOutcome, InboundPersistenceError>>;

type IngestInboundMailOptions = {
  attempt: InboundAttempt;
  raw: Uint8Array;
  envelope: MailEnvelope;
  receivedAt: string;
  inboundDomain: string;
  verify: MailVerifier;
  verifyOriginal?: typeof verifyOriginalSignature;
  scan: AttachmentScanVerdict;
  persist: InboundDeliveryStore;
};

const projectAuthentication = (auth: MailAuthentication) => {
  const dkim =
    auth.dkim.find(({ result }) => result === "pass") ?? auth.dkim.at(0);
  return {
    spf: AUTH_PROJECTION[auth.spf.result],
    dkim: dkim ? AUTH_PROJECTION[dkim.result] : "none",
    dmarc: AUTH_PROJECTION[auth.dmarc],
    alignedIdentifier: auth.fromDomain,
  } satisfies CorrespondenceAuthentication;
};

/** How the record's message reached the matter, by where it was found. */
const INTAKE = {
  none: "direct",
  inline: "forwarded_inline",
  attached: "forwarded_attachment",
} as const satisfies Record<ParsedInboundMessage["forwardSource"], string>;

type ProjectProvenanceOptions = {
  parsed: ParsedInboundMessage;
  authenticatedSender: CorrespondenceAuthenticatedSender;
  verifyOriginal: typeof verifyOriginalSignature;
};

const projectProvenance = async ({
  parsed,
  authenticatedSender,
  verifyOriginal,
}: ProjectProvenanceOptions) => {
  switch (parsed.forwardSource) {
    case "none":
      return Result.ok({
        source: "delivery",
        intake: INTAKE.none,
        authenticatedSender,
        originalSignature: null,
      } as const satisfies CorrespondenceProvenance);
    case "inline":
      return Result.ok({
        source: "delivery",
        intake: INTAKE.inline,
        authenticatedSender,
        originalSignature: { status: "unverified" },
      } as const satisfies CorrespondenceProvenance);
    case "attached": {
      const signature = await verifyOriginal(parsed.originalRaw);
      return signature.map(
        (originalSignature) =>
          ({
            source: "delivery",
            intake: INTAKE.attached,
            authenticatedSender,
            originalSignature,
          }) as const satisfies CorrespondenceProvenance,
      );
    }
    default:
      parsed satisfies never;
      return panic("Unhandled inbound extraction provenance");
  }
};

type InboundMetadataOptions = Pick<
  IngestInboundMailOptions,
  "envelope" | "receivedAt" | "inboundDomain"
>;

const resolveInboundTokens = ({
  envelope,
  receivedAt,
  inboundDomain,
}: InboundMetadataOptions) => {
  const metadata = v.safeParse(deliveryMetadataSchema, {
    envelope,
    receivedAt,
  });
  if (!metadata.success) {
    return Result.err(
      new InboundIngestError({
        message: "Invalid inbound envelope",
        reason: "invalid-envelope",
      }),
    );
  }
  const tokens = new Set<string>();
  for (const recipient of envelope.recipients) {
    const token = parseInboundAddressToken(recipient, inboundDomain);
    if (token.isOk()) {
      tokens.add(token.value);
    }
  }
  return Result.ok(tokens);
};

type PersistClassifiedDeliveryOptions = Omit<
  PersistInboundDeliveryOptions,
  "token"
> & {
  tokens: Set<string>;
  persist: InboundDeliveryStore;
};

const persistClassifiedDelivery = async ({
  attempt,
  tokens,
  receivedAt,
  deliveryKey,
  delivery,
  persist,
}: PersistClassifiedDeliveryOptions) => {
  if (tokens.size === 0) {
    return Result.ok([
      { status: "dropped", reason: "unknown_recipient" },
    ] satisfies InboundDeliveryOutcome[]);
  }
  const outcomes: InboundDeliveryOutcome[] = [];
  for (const token of tokens) {
    const persisted = await Result.tryPromise({
      try: async () =>
        await persist({ attempt, token, receivedAt, deliveryKey, delivery }),
      catch: () =>
        new InboundIngestError({
          message: "Inbound filing could not complete",
          reason: "persistence-unavailable",
        }),
    });
    if (persisted.isErr()) {
      return persisted;
    }
    if (persisted.value.isErr()) {
      return Result.err(
        new InboundIngestError({
          message: "Inbound filing could not complete",
          reason: "persistence-unavailable",
        }),
      );
    }
    outcomes.push(persisted.value.value);
  }
  return Result.ok(outcomes);
};

type RecordOversizedInboundMailOptions = InboundMetadataOptions & {
  attempt: InboundAttempt;
  deliveryKey: string;
  persist: InboundDeliveryStore;
};

export const recordOversizedInboundMail = async ({
  attempt,
  deliveryKey,
  persist,
  ...metadata
}: RecordOversizedInboundMailOptions) => {
  const tokens = resolveInboundTokens(metadata);
  if (tokens.isErr()) {
    return tokens;
  }
  return await persistClassifiedDelivery({
    attempt,
    tokens: tokens.value,
    receivedAt: metadata.receivedAt,
    deliveryKey,
    delivery: { status: "drop", sender: null, reason: "message_too_large" },
    persist,
  });
};

/** A check that gave no answer, and what the last attempt makes of it. */
type UnavailableCheck = {
  error: InboundIngestError;
  unchecked: Extract<
    ClassifiedDelivery,
    { status: "unverified" | "unchecked" }
  >;
};

type ClassifyMessageOptions = Pick<
  IngestInboundMailOptions,
  "raw" | "envelope" | "receivedAt" | "verify" | "scan"
> & {
  verifyOriginal: typeof verifyOriginalSignature;
  parsed: Result<ParsedInboundMessage, InboundRefusal>;
};

const classifyMessage = async ({
  raw,
  envelope,
  receivedAt,
  verify,
  verifyOriginal,
  scan,
  parsed,
}: ClassifyMessageOptions): Promise<
  Result<ClassifiedDelivery, UnavailableCheck>
> => {
  const { outerSender } = parsed.isErr() ? parsed.error : parsed.value;
  if (!outerSender) {
    // Nobody vouches for it, so the list says nothing of what it held.
    return Result.ok({
      status: "drop",
      sender: null,
      reason: "malformed_message",
    });
  }
  const unverified = () =>
    Result.err({
      error: new InboundIngestError({
        message: "Inbound verification is unavailable",
        reason: "verification-unavailable",
      }),
      unchecked: { status: "unverified", sender: outerSender },
    } as const satisfies UnavailableCheck);
  const authenticated = await verify({
    raw,
    envelope,
    fromAddress: outerSender,
  });
  if (authenticated.isErr()) {
    return unverified();
  }
  const authentication = authenticated.value;
  if (!hasAlignedAuthentication(authentication, outerSender)) {
    return authentication.dmarc === "temperror" ||
      authentication.spf.result === "temperror" ||
      authentication.dkim.some(({ result }) => result === "temperror")
      ? unverified()
      : Result.ok({
          status: "drop",
          sender: outerSender,
          reason: "authentication_failed",
        });
  }
  if (parsed.isErr()) {
    return Result.ok({
      status: "refused",
      sender: outerSender,
      reason: PARSE_DROP_REASON[parsed.error.reason],
      attachmentName: parsed.error.attachmentName,
      authentication,
      recordKey: null,
    });
  }
  const covering =
    parsed.value.forwardSource === "none" ? null : parsed.value.covering;
  // Colleagues may forward the same original, so what came with it tells
  // whether this very email was filed.
  const recordKey = deliveredCorrespondenceKey({
    intake: covering ? INTAKE.none : INTAKE[parsed.value.forwardSource],
    messageId: (covering ?? parsed.value.message).messageId,
    contentHash: (covering ?? parsed.value.message).contentHash,
  });
  // The checks below cover the whole message and name no attachment.
  const unfiled: UnfiledDelivery = {
    sender: outerSender,
    attachmentName: null,
    authentication,
    recordKey,
  };
  const { from } = parsed.value.message;
  if (!from) {
    return Result.ok({
      status: "refused",
      reason: "malformed_message",
      ...unfiled,
    });
  }
  if (scan === "unavailable") {
    return Result.err({
      error: new InboundIngestError({
        message: "Inbound scanning is unavailable",
        reason: "scan-unavailable",
      }),
      unchecked: { status: "unchecked", ...unfiled },
    });
  }
  if (scan !== "pass") {
    // An inconclusive provider verdict is immutable; retrying cannot resolve
    // it.
    return Result.ok({
      status: "refused",
      reason: "attachment_rejected",
      ...unfiled,
    });
  }
  const message = { ...parsed.value.message, from };
  const authenticatedSender = {
    address: outerSender,
    ...projectAuthentication(authentication),
  };
  const provenance = await projectProvenance({
    parsed: parsed.value,
    authenticatedSender,
    verifyOriginal,
  });
  if (provenance.isErr()) {
    return Result.err({
      error: new InboundIngestError({
        message: "Original signature verification is unavailable",
        reason: "verification-unavailable",
      }),
      unchecked: { status: "unchecked", ...unfiled },
    });
  }
  return Result.ok({
    status: "candidate",
    sender: outerSender,
    recordKey,
    attachments: message.attachments,
    authentication,
    message: correspondenceFromMessage({
      message,
      provenance: provenance.value,
      sender: outerSender,
      receivedAt,
    }),
    covering: covering && {
      attachments: covering.attachments,
      message: correspondenceFromMessage({
        message: { ...covering, from: outerSender },
        provenance: {
          source: "delivery",
          intake: INTAKE.none,
          authenticatedSender,
          originalSignature: null,
        },
        sender: outerSender,
        receivedAt,
      }),
    },
  });
};

export const ingestInboundMail = async ({
  attempt,
  raw,
  envelope,
  receivedAt,
  inboundDomain,
  verify,
  verifyOriginal = verifyOriginalSignature,
  scan,
  persist,
}: IngestInboundMailOptions) => {
  const resolvedTokens = resolveInboundTokens({
    envelope,
    receivedAt,
    inboundDomain,
  });
  if (resolvedTokens.isErr()) {
    return resolvedTokens;
  }
  const tokens = resolvedTokens.value;
  if (tokens.size === 0) {
    return Result.ok([
      { status: "dropped", reason: "unknown_recipient" },
    ] satisfies InboundDeliveryOutcome[]);
  }

  const parsed = (
    await Result.tryPromise({
      try: async () => await parseInboundMessage(raw),
      catch: (): InboundRefusal => ({
        reason: "invalidMime",
        attachmentName: null,
        outerSender: null,
      }),
    })
  ).andThen((result) => result);
  const delivery = await classifyMessage({
    raw,
    envelope,
    receivedAt,
    verify,
    verifyOriginal,
    scan,
    parsed,
  });
  if (delivery.isErr() && attempt === "retryable") {
    return Result.err(delivery.error.error);
  }
  const deliveryKey = createSha256()
    .update(String(raw.byteLength))
    .update(raw.subarray(0, INBOUND_MAIL_LIMITS.rawBytes))
    .digest("hex");
  return await persistClassifiedDelivery({
    attempt,
    tokens,
    receivedAt,
    deliveryKey,
    delivery: delivery.isErr() ? delivery.error.unchecked : delivery.value,
    persist,
  });
};
