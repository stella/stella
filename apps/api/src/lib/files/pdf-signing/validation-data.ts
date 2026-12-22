import { Result } from "better-result";

import { openSigningEditor } from "@/api/lib/files/darkline-page-editor";
import { PdfRevisionAppendError } from "@/api/lib/files/pdf-signatures";
import { parseCertificate } from "@/api/lib/files/pdf-signing/certificate-chain";
import type { TrackedRevocationProvider } from "@/api/lib/files/pdf-signing/revocation";

type ValidationMaterial = {
  certificates: Uint8Array[];
  crls: Uint8Array[];
  ocspResponses: Uint8Array[];
};

const isSelfSigned = (der: Uint8Array) => {
  const certificate = parseCertificate(der);
  return certificate?.subject.isEqual(certificate.issuer) === true;
};

/**
 * Whether `chain[index]` is the self-signed root that ends the chain. Only
 * the top counts: the chain builder verified its self-signature, while a
 * self-issued certificate further down (a key rollover) is signed by
 * another key and needs revocation data like any other.
 */
const isChainRoot = (chain: readonly Uint8Array[], index: number) => {
  const certificate = chain[index];
  return (
    index === chain.length - 1 &&
    certificate !== undefined &&
    isSelfSigned(certificate)
  );
};

/** The certificates of `chain` with no revocation data behind them. */
const uncoveredIn = (
  chain: readonly Uint8Array[],
  provider: TrackedRevocationProvider,
) =>
  chain.filter(
    (certificate, index) =>
      !isChainRoot(chain, index) && !provider.covers(certificate),
  );

/**
 * Revocation data for each certificate of `chain` (leaf first, issuers
 * after), OCSP first and the CRL when OCSP has nothing. The self-signed
 * root at the top is trusted by being a root and has nothing to check, and
 * a certificate the provider already covers had its data gathered by an
 * earlier call, for a chain sharing it or a document timestamp from the
 * same authority.
 */
const gatherRevocation = async (
  chain: readonly Uint8Array[],
  provider: TrackedRevocationProvider,
  material: ValidationMaterial,
) => {
  for (const [index, certificate] of chain.entries()) {
    if (isChainRoot(chain, index) || provider.covers(certificate)) {
      continue;
    }
    const issuer = chain[index + 1];
    const ocsp =
      issuer === undefined ? null : await provider.getOCSP(certificate, issuer);
    if (ocsp) {
      material.ocspResponses.push(ocsp);
      continue;
    }
    const crl = await provider.getCRL(certificate, issuer);
    if (crl) {
      material.crls.push(crl);
    }
  }
};

/**
 * The certificates of `signerChain` that revocation data says are revoked.
 * Unavailable data revokes nothing: that only costs the B-LT claim.
 */
export const findRevokedCertificates = async ({
  provider,
  signerChain,
}: {
  provider: TrackedRevocationProvider;
  signerChain: readonly Uint8Array[];
}): Promise<{ material: ValidationMaterial; revoked: Uint8Array[] }> => {
  const material: ValidationMaterial = {
    certificates: [...signerChain],
    crls: [],
    ocspResponses: [],
  };
  await gatherRevocation(signerChain, provider, material);
  return {
    material,
    revoked: signerChain.filter((certificate) =>
      provider.isRevoked(certificate),
    ),
  };
};

type GatheredValidationData = {
  material: ValidationMaterial;
  /** Certificates of either chain with no revocation data behind them. */
  uncovered: Uint8Array[];
};

/**
 * Add the timestamp authority's certificates and their revocation data to
 * what {@link findRevokedCertificates} gathered for the signer.
 */
export const gatherValidationData = async ({
  provider,
  signer,
  signerChain,
  timestampChain,
}: {
  provider: TrackedRevocationProvider;
  signer: ValidationMaterial;
  /** The signing certificate first, then its issuers. */
  signerChain: readonly Uint8Array[];
  /** The timestamp's signing certificate first, then its issuers. */
  timestampChain: readonly Uint8Array[];
}): Promise<GatheredValidationData> => {
  const material: ValidationMaterial = {
    certificates: [...signer.certificates, ...timestampChain],
    crls: [...signer.crls],
    ocspResponses: [...signer.ocspResponses],
  };
  await gatherRevocation(timestampChain, provider, material);

  // B-LT needs validation data for the timestamp as much as for the
  // signature: both chains count.
  return {
    material,
    uncovered: [
      ...uncoveredIn(signerChain, provider),
      ...uncoveredIn(timestampChain, provider),
    ],
  };
};

/**
 * Validation data for an archival document timestamp's chain, after the
 * signature's own store is embedded: only certificates and revocation data
 * that store does not already hold, so a document timestamp from the
 * signature's authority adds nothing. Empty material means nothing to embed.
 */
export const gatherArchivalValidationData = async ({
  embeddedCertificates,
  provider,
  timestampChain,
}: {
  /** Certificates the document's store already holds. */
  embeddedCertificates: readonly Uint8Array[];
  provider: TrackedRevocationProvider;
  /** The document timestamp's signing certificate first, then its issuers. */
  timestampChain: readonly Uint8Array[];
}): Promise<GatheredValidationData> => {
  const embedded = new Set(
    embeddedCertificates.map((certificate) => certificate.toHex()),
  );
  const material: ValidationMaterial = {
    certificates: timestampChain.filter(
      (certificate) => !embedded.has(certificate.toHex()),
    ),
    crls: [],
    ocspResponses: [],
  };
  await gatherRevocation(timestampChain, provider, material);
  return {
    material,
    uncovered: uncoveredIn(timestampChain, provider),
  };
};

/** Whether `material` holds anything a store would carry. */
export const hasValidationMaterial = ({
  certificates,
  crls,
  ocspResponses,
}: ValidationMaterial) =>
  certificates.length + crls.length + ocspResponses.length > 0;

/**
 * Append a Document Security Store holding `material` as an incremental
 * update. Entries an earlier DSS already carries are kept, so validation
 * data other signers left behind stays with the document.
 */
export const embedValidationData = async (
  source: Uint8Array,
  material: ValidationMaterial,
) =>
  Result.tryPromise({
    try: async () => {
      using editor = await openSigningEditor(source);
      for (const entry of material.certificates) {
        editor.evidence("Certs", entry);
      }
      for (const entry of material.ocspResponses) {
        editor.evidence("OCSPs", entry);
      }
      for (const entry of material.crls) {
        editor.evidence("CRLs", entry);
      }
      return editor.appendEvidence();
    },
    catch: (cause) =>
      new PdfRevisionAppendError({
        blocker: String(cause),
        message: "Could not append validation data.",
      }),
  });
