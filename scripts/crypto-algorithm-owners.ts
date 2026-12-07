// Files allowed to use quantum-vulnerable public-key cryptography (RSA, ECDSA,
// ECDH, EdDSA, X25519, DH), a named classically weak algorithm, or a crypto
// site the policy cannot check, each with the reason, the party that dictates
// it and the site kinds it owns. `crypto-algorithm-policy` reads this
// registry; `scripts/crypto-inventory.ts --check` fails on a site no entry
// covers, on an entry whose reason does not admit a kind it claims, and on a
// claimed kind or weak algorithm with no site left.

export const CRYPTO_OWNER_REASONS = {
  "external-protocol":
    "A third party dictates the algorithm (e-invoicing, push, identity providers, signatures, mail).",
  "awaiting-pq-library":
    "Stella controls both ends; move to ML-DSA or ML-KEM once the runtime library supports it.",
  "hardware-bound":
    "The key lives in a Secure Enclave, TPM or smartcard limited to classical curves.",
  "legacy-verification":
    "Verifies third-party artifacts already signed or digested with an older algorithm.",
  "persisted-identifier":
    "A non-secret identifier already persisted with this digest; changing it orphans stored keys.",
  "operator-tls-opt-out":
    "An operator setting that verifies certificates by default may turn verification off for an endpoint no trust anchor validates.",
} as const;

export type CryptoOwnerReason = keyof typeof CRYPTO_OWNER_REASONS;

/** Site kinds an owner can claim; weak algorithms are named in `weakAlgorithms`. */
export const OWNED_SITE_KINDS = [
  "public-key",
  "unresolved-digest",
  "unresolved-cipher",
  "indirect-use",
  "tls-override",
] as const;

export type OwnedSiteKind = (typeof OWNED_SITE_KINDS)[number];

/** The site kinds each reason can admit. */
export const REASON_SITE_KINDS = {
  "external-protocol": [
    "public-key",
    "unresolved-digest",
    "unresolved-cipher",
    "indirect-use",
  ],
  "awaiting-pq-library": ["public-key", "indirect-use"],
  "hardware-bound": ["public-key"],
  "legacy-verification": ["public-key", "unresolved-digest", "indirect-use"],
  "persisted-identifier": [],
  "operator-tls-opt-out": ["tls-override"],
} as const satisfies Record<CryptoOwnerReason, readonly OwnedSiteKind[]>;

/** Classically weak algorithms an owner may name; any other weak use has no escape. */
export const WEAK_ALGORITHMS = [
  "MD5",
  "MD4",
  "SHA-1",
  "RIPEMD-160",
  "AES-CBC",
  "AES-CTR",
] as const;

export type WeakAlgorithm = (typeof WEAK_ALGORITHMS)[number];

type OwnerFor<Reason extends CryptoOwnerReason> = {
  readonly reason: Reason;
  /** Who dictates or holds the other end: a protocol, service or device. */
  readonly counterpart: string;
  /** The site kinds this file holds; each needs a site and a reason that admits it. */
  readonly sites: readonly (typeof REASON_SITE_KINDS)[Reason][number][];
  /** Weak algorithms the counterpart still dictates in this file; usually none. */
  readonly weakAlgorithms: readonly WeakAlgorithm[];
};

export type CryptoOwner = {
  [Reason in CryptoOwnerReason]: OwnerFor<Reason>;
}[CryptoOwnerReason];

/** Whether `reason` admits a site of `kind`. */
export const reasonAdmits = (
  reason: CryptoOwnerReason,
  kind: OwnedSiteKind,
): boolean => {
  const admitted: readonly OwnedSiteKind[] = REASON_SITE_KINDS[reason];
  return admitted.includes(kind);
};

// Every source the policy can report on mentions one of these, so the rule
// and the census skip other files without walking them.
export const CRYPTO_CANDIDATE_SOURCE =
  /crypto|subtle|jose|mailauth|pkijs|saml|\bBun\b|"bun"|rejectUnauthorized|checkServerIdentity|NODE_TLS_REJECT_UNAUTHORIZED|minVersion|secureProtocol|modulusLength|\balg\b|algorithm|hash|AES-/iu;

export const CRYPTO_ALGORITHM_OWNERS = {
  "apps/api/src/agent-auth/id-jag.ts": {
    reason: "external-protocol",
    counterpart:
      "ID-JAG assertions signed by trusted enterprise identity providers (JWKS)",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "apps/api/src/handlers/files/content-grant-audit.integration.test.ts": {
    reason: "legacy-verification",
    counterpart:
      "Detached CMS signatures stating a SHA-1 digest of the signed file, built by the test",
    sites: [],
    weakAlgorithms: ["SHA-1"],
  },
  "apps/api/src/lib/auth/apple-sign-in.ts": {
    reason: "external-protocol",
    counterpart: "Sign in with Apple client secret (ES256)",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "apps/api/src/lib/business-registries/desktop/proof.ts": {
    reason: "awaiting-pq-library",
    counterpart: "Stella desktop device key (DPoP proof, P-256)",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "apps/api/src/lib/email/inbound/authentication.ts": {
    reason: "external-protocol",
    counterpart: "DKIM and ARC signatures of sending mail domains",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "apps/api/src/lib/files/pdf-signing/certificate-chain.ts": {
    reason: "external-protocol",
    counterpart:
      "X.509 certificate chains issued by trust service providers (RFC 5280)",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "apps/api/src/lib/files/pdf-signing/revocation.ts": {
    reason: "external-protocol",
    counterpart:
      "OCSP responses and CRLs signed by certificate issuers (RFC 6960, RFC 5280)",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "apps/api/src/lib/files/pdf-signing/timestamp-token.ts": {
    reason: "legacy-verification",
    counterpart:
      "RFC 3161 timestamp authorities (RFC 5280 SHA-1 key identifiers)",
    sites: ["public-key", "unresolved-digest"],
    weakAlgorithms: ["SHA-1"],
  },
  "apps/api/src/lib/files/pdf-signing/verify-signature.ts": {
    reason: "external-protocol",
    counterpart: "PAdES/CMS signatures by the signer's eIDAS X.509 certificate",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "apps/api/src/lib/files/signature-pairing.ts": {
    reason: "legacy-verification",
    counterpart:
      "Detached signatures stating a SHA-1, SHA-384 or SHA-512 digest of the signed file",
    sites: ["unresolved-digest"],
    weakAlgorithms: [],
  },
  "apps/api/src/lib/files/xades-signers.ts": {
    reason: "legacy-verification",
    counterpart: "XAdES signatures using the XML-DSig SHA-1 digest method",
    sites: [],
    weakAlgorithms: ["SHA-1"],
  },
  "apps/api/src/lib/files/xades.ts": {
    reason: "legacy-verification",
    counterpart: "XAdES SigningCertificate digests computed with SHA-1",
    sites: [],
    weakAlgorithms: ["SHA-1"],
  },
  "apps/api/src/lib/push/apns-provider-token.ts": {
    reason: "external-protocol",
    counterpart: "Apple Push Notification service provider token (ES256)",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "apps/api/src/lib/redis-options.ts": {
    reason: "operator-tls-opt-out",
    counterpart:
      "Redis endpoint certificate verification (REDIS_TLS_REJECT_UNAUTHORIZED, default true)",
    sites: ["tls-override"],
    weakAlgorithms: [],
  },
  "apps/api/src/lib/scouts/document-deadlines.logic.ts": {
    reason: "persisted-identifier",
    counterpart: "Stored deadline signal dedupe keys (deadline:v1)",
    sites: [],
    weakAlgorithms: ["SHA-1"],
  },
  "apps/api/src/scripts/better-auth-microsoft-identity-map.logic.ts": {
    reason: "external-protocol",
    counterpart: "Microsoft identity platform ID tokens (RS256)",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "apps/api/src/scripts/better-auth-microsoft-identity-map.ts": {
    reason: "external-protocol",
    counterpart: "Microsoft identity platform signing keys (JWKS)",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "apps/api/src/scripts/better-auth-sign-in-replay.ts": {
    reason: "external-protocol",
    counterpart:
      "Microsoft identity platform ID tokens (RS256), replayed locally",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "apps/api/src/scripts/mcp-canary.ts": {
    reason: "awaiting-pq-library",
    counterpart:
      "Stella desktop device proof (DPoP, P-256), probed by the canary",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "apps/api/src/server.ts": {
    reason: "operator-tls-opt-out",
    counterpart:
      "Redis endpoint certificate verification (REDIS_TLS_REJECT_UNAUTHORIZED, default true)",
    sites: ["tls-override"],
    weakAlgorithms: [],
  },
  "apps/api/src/tests/fixtures/signature-files.ts": {
    reason: "legacy-verification",
    counterpart:
      "CMS and XAdES test signatures stating each digest a signer may choose",
    sites: ["unresolved-digest"],
    weakAlgorithms: [],
  },
  "apps/api/src/tests/helpers/fake-sqs.ts": {
    reason: "external-protocol",
    counterpart: "Amazon SQS ReceiveMessage MD5OfBody, checked by the AWS SDK",
    sites: [],
    weakAlgorithms: ["MD5"],
  },
  "apps/collab/src/index.ts": {
    reason: "operator-tls-opt-out",
    counterpart:
      "Redis endpoint certificate verification (REDIS_TLS_REJECT_UNAUTHORIZED, default true)",
    sites: ["tls-override"],
    weakAlgorithms: [],
  },
  "apps/collab/src/redis-options.ts": {
    reason: "operator-tls-opt-out",
    counterpart:
      "Redis endpoint certificate verification (rejectUnauthorized option, default true)",
    sites: ["tls-override"],
    weakAlgorithms: [],
  },
  "apps/collab/src/server.ts": {
    reason: "operator-tls-opt-out",
    counterpart:
      "Redis endpoint certificate verification (redisTlsRejectUnauthorized option, default true)",
    sites: ["tls-override"],
    weakAlgorithms: [],
  },
  "apps/mobile/scripts/publish-update.ts": {
    reason: "external-protocol",
    counterpart: "Expo Updates manifest code signing (RSA-SHA256)",
    sites: ["public-key"],
    weakAlgorithms: [],
  },
  "packages/invoicing/src/ksef/client.test.ts": {
    reason: "external-protocol",
    counterpart: "KSeF 2.0 API test double (AES-256-CBC invoice encryption)",
    sites: ["unresolved-digest"],
    weakAlgorithms: ["AES-CBC"],
  },
  "packages/invoicing/src/ksef/client.ts": {
    reason: "external-protocol",
    counterpart:
      "KSeF 2.0 API (RSA-OAEP key transport, ECDSA/RSA challenge signing, AES-256-CBC invoices)",
    sites: ["public-key"],
    weakAlgorithms: ["AES-CBC"],
  },
  "packages/redis-config/src/connection.ts": {
    reason: "operator-tls-opt-out",
    counterpart:
      "Redis endpoint certificate verification (rejectUnauthorized option, default true)",
    sites: ["tls-override"],
    weakAlgorithms: [],
  },
} as const satisfies Readonly<Record<string, CryptoOwner>>;
