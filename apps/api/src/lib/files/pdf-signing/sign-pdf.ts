import { Result, TaggedError } from "better-result";
/** Darkline reserves a revision in each request. The desktop signs the
 * digest of the CMS attributes between requests. All revision inputs,
 * including the date and stamp, must be replayed from the prepared session. */

import { pushEach } from "@stll/collections";
import { createSha256, sha256Bytes as hashSha256Bytes } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import type { PdfSigningKeyType } from "@/api/db/schema";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import {
  createSignatureField,
  openSigningEditor,
} from "@/api/lib/files/darkline-page-editor";
import { rawBytesCarrySignature } from "@/api/lib/files/pdf-signatures";
import { addArchivalTimestamp } from "@/api/lib/files/pdf-signing/archival-timestamp";
import type { PdfSigningSignatureAlgorithm } from "@/api/lib/files/pdf-signing/certificate";
import {
  detachedSignature,
  reservedRevision,
} from "@/api/lib/files/pdf-signing/detached-signature";
import { createTrackedRevocationProvider } from "@/api/lib/files/pdf-signing/revocation";
import type { TrackedRevocationProvider } from "@/api/lib/files/pdf-signing/revocation";
import {
  addSignatureStamp,
  certificateSubjectName,
  PdfSigningStampError,
  stampLines,
} from "@/api/lib/files/pdf-signing/stamp";
import type { SignatureStamp } from "@/api/lib/files/pdf-signing/stamp";
import { loadStampFonts } from "@/api/lib/files/pdf-signing/stamp-font";
import { assessTimestamp } from "@/api/lib/files/pdf-signing/timestamp-assessment";
import {
  createFallbackTimestampAuthority,
  PdfSigningTimestampUnavailableError,
} from "@/api/lib/files/pdf-signing/timestamp-authority";
import type { NamedTimestampAuthority } from "@/api/lib/files/pdf-signing/timestamp-authority";
import type { TimestampTrust } from "@/api/lib/files/pdf-signing/timestamp-trust";
import {
  embedValidationData,
  findRevokedCertificates,
  gatherValidationData,
} from "@/api/lib/files/pdf-signing/validation-data";
import { withTimeout } from "@/api/lib/with-timeout";

/**
 * PAdES levels this pipeline produces (ETSI EN 319 142-1): without trusted
 * time a signature claims its own time (B-B); with a timestamp it is B-T;
 * with validation data for its whole chain as well, B-LT; sealed by an
 * archival document timestamp over all of that, B-LTA.
 */
type PdfSigningLevel = "B-B" | "B-T" | "B-LT" | "B-LTA";

/** Phase 1 is local work over the stored bytes. */
const PDF_SIGNING_PREPARE_TIMEOUT_MS = 30_000;
/**
 * Phase 2 adds the timestamp authorities, tried in turn, and the revocation
 * fetches; both are bounded on their own, this bounds the whole.
 */
const PDF_SIGNING_APPLY_TIMEOUT_MS = 75_000;
/**
 * The archival timestamp gets what is left of phase 2's budget, at most
 * this: it only ever adds to a signature that is already complete, so it
 * must finish inside the budget rather than let the whole embedding time
 * out.
 */
const ARCHIVAL_TIMESTAMP_TIMEOUT_MS = 20_000;
const APPLY_DEADLINE_MARGIN_MS = 2000;

class PdfSigningError extends TaggedError("PdfSigningError")<{
  message: string;
  cause?: unknown;
}> {}

export class PdfSigningDigestMismatchError extends TaggedError(
  "PdfSigningDigestMismatchError",
)<{ message: string }> {}

/**
 * The document already carries signatures and Darkline could only sign it by
 * rewriting the whole file, which would break every one of them.
 */
export class PdfSigningWouldBreakSignaturesError extends TaggedError(
  "PdfSigningWouldBreakSignaturesError",
)<{ message: string }> {}

/** Revocation data says a certificate of the signer's chain is revoked. */
export class PdfSigningCertificateRevokedError extends TaggedError(
  "PdfSigningCertificateRevokedError",
)<{ message: string }> {}

/**
 * The document carries a certification that permits no changes, so any
 * signature appended to it would break the certification.
 */
export class PdfSigningCertifiedDocumentError extends TaggedError(
  "PdfSigningCertifiedDocumentError",
)<{ message: string }> {}

/**
 * The CMS would not fit the reserved `/Contents`. Raised in phase 1, where
 * the stand-in signature is at least as large as anything phase 2 embeds.
 */
export class PdfSigningPlaceholderTooSmallError extends TaggedError(
  "PdfSigningPlaceholderTooSmallError",
)<{ message: string; availableBytes: number; requiredBytes: number }> {}

/**
 * Bytes reserved in `/Contents` for everything that is not a certificate:
 * the signed attributes, SignerInfo and CMS framing.
 */
const CMS_OVERHEAD_BYTES = 4096;
/** An RSA-8192 signature; every EC and smaller RSA signature is shorter. */
const SIGNATURE_VALUE_MAX_BYTES = 1024;
/**
 * A timestamp token is an unsigned attribute of the CMS, so it shares
 * `/Contents`. Tokens carry the authority's certificate and often its chain;
 * this covers the large ones seen from qualified authorities.
 */
const TIMESTAMP_TOKEN_RESERVE_BYTES = 16_384;
const PLACEHOLDER_FLOOR_BYTES = 16_384;
const TIMESTAMPED_PLACEHOLDER_FLOOR_BYTES = 32_768;
const PLACEHOLDER_GRANULARITY_BYTES = 1024;

/**
 * The `/Contents` reservation for this signer: its certificates, the largest
 * signature value, the CMS framing and, when a timestamp is coming, room for
 * the token. The size feeds the hashed byte range, so it is computed once in
 * phase 1 and replayed from the session in phase 2.
 */
export const signaturePlaceholderSize = ({
  certificate,
  certificateChain,
  timestamped,
}: {
  certificate: Uint8Array;
  certificateChain: readonly Uint8Array[];
  timestamped: boolean;
}): number => {
  const needed =
    certificate.byteLength +
    certificateChain.reduce((total, entry) => total + entry.byteLength, 0) +
    SIGNATURE_VALUE_MAX_BYTES +
    CMS_OVERHEAD_BYTES +
    (timestamped ? TIMESTAMP_TOKEN_RESERVE_BYTES : 0);
  const rounded =
    Math.ceil(needed / PLACEHOLDER_GRANULARITY_BYTES) *
    PLACEHOLDER_GRANULARITY_BYTES;
  return Math.max(
    rounded,
    timestamped ? TIMESTAMPED_PLACEHOLDER_FLOOR_BYTES : PLACEHOLDER_FLOOR_BYTES,
  );
};

type SigningIdentity = {
  certificate: Uint8Array;
  certificateChain: Uint8Array[];
  keyType: PdfSigningKeyType;
  signatureAlgorithm: PdfSigningSignatureAlgorithm;
};

type SigningInvocation = SigningIdentity & {
  basePdf: Uint8Array;
  location: string | null;
  /** `/Contents` reservation in bytes; see {@link signaturePlaceholderSize}. */
  placeholderSize: number;
  reason: string | null;
  signingTime: Date;
  /** A visible stamp to sign into, or `null` for an invisible signature. */
  stamp: SignatureStamp | null;
};

const prepareRevision = async (invocation: SigningInvocation) => {
  using original = await openSigningEditor(invocation.basePdf);
  if (original.certification() === 1) {
    return Result.err(
      new PdfSigningCertifiedDocumentError({
        message: "This PDF is certified and its certification forbids changes.",
      }),
    );
  }
  const signed = rawBytesCarrySignature(invocation.basePdf);
  const repair = !original.canAppend();
  if (repair && (signed || original.protected)) {
    return Result.err(
      new PdfSigningWouldBreakSignaturesError({
        message:
          "Signing this PDF would invalidate the signatures it already carries.",
      }),
    );
  }
  // Every save in the two passes must replay the same revision IDs, even
  // when a repaired input or a form requires a separate save before signing.
  const sourceId = hashSha256Bytes(invocation.basePdf);
  const revisionId = (step: "repair" | "form" | "signature") =>
    createSha256()
      .update(sourceId)
      .update(invocation.certificate)
      .update(invocation.signingTime.toISOString())
      .update(step)
      .digest()
      .subarray(0, 16);
  if (repair) {
    original.signingId(revisionId("repair"));
  }
  using repaired = repair ? await openSigningEditor(original.save()) : null;
  const pdf = repaired ?? original;
  if (!signed && pdf.needsAppearances()) {
    pdf.signingId(revisionId("form"));
    pdf.prepareForm();
  }
  pdf.signingId(revisionId("signature"));
  using field = await createSignatureField();
  if (invocation.stamp !== null) {
    const stamp = addSignatureStamp({
      field,
      pdf,
      stamp: invocation.stamp,
      fonts: await loadStampFonts(),
      lines: stampLines({
        location: invocation.location,
        reason: invocation.reason,
        signerName: certificateSubjectName(invocation.certificate),
        signingTime: invocation.signingTime,
        stamp: invocation.stamp,
      }),
    });
    if (stamp.isErr()) {
      return stamp;
    }
  }
  const date = `D:${invocation.signingTime
    .toISOString()
    .slice(0, 19)
    .replaceAll(/[-T:]/gu, "")}Z`;
  const bytes = field.reserve(
    pdf,
    invocation.placeholderSize,
    date,
    invocation.reason ?? "",
    invocation.location ?? "",
  );
  const revision = reservedRevision(
    bytes,
    field.offset(),
    invocation.placeholderSize,
  );
  const cms = detachedSignature({ ...invocation, digest: revision.digest });
  return Result.ok({
    cms,
    fill: revision.fill,
    needsAppearances: pdf.needsAppearances(),
    digestHex: hashSha256Bytes(cms.signedAttributes).toHex(),
  });
};

type CapturedSigningDigest = {
  /** SHA-256 of `signedAttributes`: what the desktop's keychain signs. */
  digestHex: string;
  /** The DER-encoded CMS signed attributes the signature covers. */
  signedAttributes: Uint8Array;
};

type CaptureSigningDigestError =
  | PdfSigningCertifiedDocumentError
  | PdfSigningError
  | PdfSigningPlaceholderTooSmallError
  | PdfSigningStampError
  | PdfSigningWouldBreakSignaturesError
  | TimeoutError;

/** What phase 1 reports for a failure that is none of its own refusals. */
const captureFailure = (cause: unknown): CaptureSigningDigestError => {
  if (
    TimeoutError.is(cause) ||
    PdfSigningStampError.is(cause) ||
    PdfSigningPlaceholderTooSmallError.is(cause)
  ) {
    return cause;
  }
  return new PdfSigningError({
    message: "Preparing the PDF signature failed.",
    cause,
  });
};

/**
 * Phase 1: the CMS signed attributes and their SHA-256, which is what the
 * desktop's keychain key signs. `reserveTimestamp` sizes the stand-in
 * signature for a phase 2 that will add a timestamp token.
 */
export const captureSigningDigest = async (
  invocation: SigningInvocation & { reserveTimestamp: boolean },
): Promise<Result<CapturedSigningDigest, CaptureSigningDigestError>> => {
  const prepare = async (): Promise<
    Result<CapturedSigningDigest, CaptureSigningDigestError>
  > => {
    const revision = await prepareRevision(invocation);
    if (revision.isErr()) {
      return revision;
    }
    const { cms, digestHex } = revision.value;
    const requiredBytes = cms.encode(
      new Uint8Array(
        SIGNATURE_VALUE_MAX_BYTES +
          (invocation.reserveTimestamp ? TIMESTAMP_TOKEN_RESERVE_BYTES : 0),
      ),
    ).length;
    if (requiredBytes > invocation.placeholderSize) {
      return Result.err(
        new PdfSigningPlaceholderTooSmallError({
          message: "The signature would not fit the space reserved for it.",
          availableBytes: invocation.placeholderSize,
          requiredBytes,
        }),
      );
    }
    return Result.ok({ signedAttributes: cms.signedAttributes, digestHex });
  };
  const prepared = await Result.tryPromise({
    try: async () =>
      await withTimeout(prepare, {
        label: "pdf-signing.capture-digest",
        timeoutMs: PDF_SIGNING_PREPARE_TIMEOUT_MS,
      }),
    catch: captureFailure,
  });
  return prepared.isErr() ? prepared : prepared.value;
};

type ApplySignatureInvocation = SigningInvocation & {
  permit: ThirdPartyOutboundPermit;
  expectedDigestHex: string;
  signature: Uint8Array;
  /** Tried in order; empty signs without trusted time. */
  timestampAuthorities: readonly NamedTimestampAuthority[];
  /** Whether `certificateChain` reaches a self-signed root. */
  certificateChainComplete: boolean;
  /**
   * What a timestamp's chain must reach for its time to count; see
   * `timestamp-trust.ts`. Nothing: timestamps are embedded, never trusted.
   */
  timestampTrust: TimestampTrust;
  revocationProvider?: TrackedRevocationProvider;
  /** Milliseconds since the epoch; phase 2's budget is measured with it. */
  now?: () => number;
};

export type AppliedSignature = {
  bytes: Uint8Array;
  /** The level actually achieved, never the configured one. */
  level: PdfSigningLevel;
  /** The authority whose timestamp the signature carries. */
  timestampAuthorityUrl: string | null;
  /** What kept the signature below B-LTA, and anything Darkline noted. */
  warnings: PdfSigningWarning[];
};

type PdfSigningWarning = { code: string; message: string };

const WARNING_LIMIT = 20;
const WARNING_MESSAGE_MAX_LENGTH = 500;

/** Warnings are stored with the version; keep what one version carries small. */
const boundWarnings = (warnings: readonly PdfSigningWarning[]) =>
  warnings.slice(0, WARNING_LIMIT).map(({ code, message }) => ({
    code: code.slice(0, 64),
    message: message.slice(0, WARNING_MESSAGE_MAX_LENGTH),
  }));

const describeError = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

type ApplySignatureError =
  | PdfSigningCertificateRevokedError
  | PdfSigningDigestMismatchError
  | PdfSigningError
  | TimeoutError;

/**
 * What phase 2 reports for a failure: its own refusals and running out of
 * time as they are, anything else as the embedding having failed.
 */
const embeddingFailure = (cause: unknown): ApplySignatureError =>
  TimeoutError.is(cause) ||
  PdfSigningDigestMismatchError.is(cause) ||
  PdfSigningCertificateRevokedError.is(cause) ||
  PdfSigningError.is(cause)
    ? cause
    : new PdfSigningError({
        message: "Embedding the PDF signature failed.",
        cause,
      });

export const applySignature = async (
  invocation: ApplySignatureInvocation,
): Promise<Result<AppliedSignature, ApplySignatureError>> => {
  const now =
    invocation.now ?? (() => Temporal.Now.instant().epochMilliseconds);
  const startedAt = now();

  const embed = async (): Promise<
    Result<AppliedSignature, ApplySignatureError>
  > => {
    const warnings: PdfSigningWarning[] = [];
    const timestampAuthority = createFallbackTimestampAuthority(
      invocation.timestampAuthorities,
    );
    const provider =
      invocation.revocationProvider ??
      createTrackedRevocationProvider({ permit: invocation.permit });
    const signerChain = [
      invocation.certificate,
      ...invocation.certificateChain,
    ];
    // Gathered before anything is embedded: validation data is only
    // needed with trusted time, and a revocation it turns up must stop
    // the signature, not just be stored beside it. Phase 1 made the same
    // check before the PIN; this one covers the minutes in between.
    const signerRevocation =
      invocation.timestampAuthorities.length > 0
        ? await findRevokedCertificates({ provider, signerChain })
        : null;
    if (signerRevocation !== null && signerRevocation.revoked.length > 0) {
      return Result.err(
        new PdfSigningCertificateRevokedError({
          message: "A certificate of the signer's chain is revoked.",
        }),
      );
    }
    const revision = await prepareRevision(invocation);
    if (revision.isErr()) {
      return Result.err(embeddingFailure(revision.error));
    }
    const { digestHex, cms, fill, needsAppearances } = revision.value;
    if (digestHex !== invocation.expectedDigestHex) {
      return Result.err(
        new PdfSigningDigestMismatchError({
          message:
            "The prepared signature no longer matches this document. Start signing again.",
        }),
      );
    }
    let timestamped: Uint8Array | null = null;
    if (invocation.timestampAuthorities.length > 0) {
      const attempt = await Result.tryPromise({
        try: async () =>
          await timestampAuthority.timestamp(
            hashSha256Bytes(invocation.signature),
            "SHA-256",
          ),
        catch: (cause) => cause,
      });
      if (attempt.isOk()) {
        timestamped = fill(cms.encode(invocation.signature, attempt.value));
      } else if (!PdfSigningTimestampUnavailableError.is(attempt.error)) {
        return Result.err(embeddingFailure(attempt.error));
      }
      if (!timestamped) {
        warnings.push({
          code: "TIMESTAMP_UNAVAILABLE",
          message: attempt.isErr()
            ? describeError(attempt.error)
            : "The timestamp token exceeds the reserved space.",
        });
      }
    }
    const bytes = timestamped ?? fill(cms.encode(invocation.signature));
    if (!bytes) {
      return Result.err(
        new PdfSigningError({
          message: "The signature exceeds the reserved space.",
        }),
      );
    }
    if (needsAppearances) {
      warnings.push({
        code: "FIELD_APPEARANCES_LEFT_TO_VIEWER",
        message:
          "The form leaves drawing its fields to the viewer, so some viewers may not show this signature.",
      });
    }

    const timestamp = timestampAuthority.used();
    if (
      timestamped === null ||
      timestamp === null ||
      signerRevocation === null
    ) {
      return Result.ok({
        bytes,
        level: "B-B",
        timestampAuthorityUrl: null,
        warnings: boundWarnings(warnings),
      } satisfies AppliedSignature);
    }

    // The timestamp's own chain is completed like the signer's: what the
    // token carries, then its issuers' AIA URLs through the guard.
    const timestampAssessment = await assessTimestamp({
      permit: invocation.permit,
      timestamp,
      trust: invocation.timestampTrust,
    });
    const validation = await gatherValidationData({
      provider,
      signer: signerRevocation.material,
      signerChain,
      timestampChain: timestampAssessment.chain,
    });
    if (!invocation.certificateChainComplete) {
      warnings.push({
        code: "CHAIN_INCOMPLETE",
        message:
          "The signer's certificate chain does not reach a root certificate.",
      });
    }
    // A PAdES level names what the signature carries, not whom a validator
    // trusts: time from an authority outside the trust bundle (a public,
    // non-qualified one) still makes B-T and up. Whether its time counts is
    // the validator's call, and the warning says this one could not vouch.
    if (!timestampAssessment.trusted) {
      warnings.push({
        code: "TIMESTAMP_UNTRUSTED",
        message:
          "The timestamp authority's chain reaches no trust anchor (shipped EU qualified services or PDF_SIGNING_TSA_TRUST_PEM); validators that do not trust it will not rely on its time.",
      });
    }
    if (!timestampAssessment.complete) {
      warnings.push({
        code: "TIMESTAMP_CHAIN_INCOMPLETE",
        message:
          "The timestamp authority's certificate chain does not reach a root certificate.",
      });
    }
    if (validation.uncovered.length > 0) {
      warnings.push({
        code: "REVOCATION_UNAVAILABLE",
        message: `No revocation data for ${validation.uncovered.length} certificate(s) in the signer's or the timestamp authority's chain.`,
      });
    }
    const embedded = await embedValidationData(bytes, validation.material);
    if (Result.isError(embedded)) {
      return Result.err(embeddingFailure(embedded.error));
    }
    // B-LT needs validation data for both chains, which only a chain that
    // reaches its root can have.
    const level =
      invocation.certificateChainComplete &&
      timestampAssessment.complete &&
      validation.uncovered.length === 0
        ? "B-LT"
        : "B-T";
    const timestampAuthorityUrl = timestampAuthority.usedUrl();
    if (level !== "B-LT") {
      return Result.ok({
        bytes: embedded.value,
        level,
        timestampAuthorityUrl,
        warnings: boundWarnings(warnings),
      } satisfies AppliedSignature);
    }

    // B-LTA: seal what is there with an archival document timestamp.
    const archival = await addArchivalTimestamp({
      bytes: embedded.value,
      embeddedCertificates: validation.material.certificates,
      permit: invocation.permit,
      provider,
      signatureTokenBytes: timestamp.token.byteLength,
      timestampAuthorities: invocation.timestampAuthorities,
      timeoutMs: Math.min(
        ARCHIVAL_TIMESTAMP_TIMEOUT_MS,
        PDF_SIGNING_APPLY_TIMEOUT_MS -
          APPLY_DEADLINE_MARGIN_MS -
          (now() - startedAt),
      ),
      trust: invocation.timestampTrust,
    });
    pushEach(warnings, archival.warnings);
    return Result.ok({
      bytes: archival.bytes,
      level: archival.status === "archived" ? "B-LTA" : level,
      timestampAuthorityUrl,
      warnings: boundWarnings(warnings),
    } satisfies AppliedSignature);
  };

  const applied = await Result.tryPromise({
    try: async () =>
      await withTimeout(embed, {
        label: "pdf-signing.apply-signature",
        timeoutMs: PDF_SIGNING_APPLY_TIMEOUT_MS,
      }),
    catch: embeddingFailure,
  });
  return Result.isError(applied) ? applied : applied.value;
};
