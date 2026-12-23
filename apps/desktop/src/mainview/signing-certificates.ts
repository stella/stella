/**
 * The certificates this computer can sign PDFs with, as the native side lists
 * them (`pdf_signing::DialogListing`).
 */

const LISTING_STATES = [
  "ready",
  "noIdentities",
  "keychainUnavailable",
  "unsupportedPlatform",
] as const;
type ListingState = (typeof LISTING_STATES)[number];

export type SigningCertificate = {
  id: string;
  /** Whose certificate it is. */
  label: string;
  issuer: string | null;
  /** `YYYY-MM-DD`. */
  expiresOn: string;
  /** The smart card or token it is on; `null` for the computer's own store. */
  token: { label: string } | null;
};

export type SigningCertificates = {
  state: ListingState;
  identities: SigningCertificate[];
};

/** A certificate is valid through the last day it names, in UTC. */
export const isExpired = (
  { expiresOn }: Pick<SigningCertificate, "expiresOn">,
  now: Date,
): boolean => expiresOn < now.toISOString().slice(0, "YYYY-MM-DD".length);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isCertificate = (value: unknown): value is SigningCertificate =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  typeof value["label"] === "string" &&
  (value["issuer"] === null || typeof value["issuer"] === "string") &&
  typeof value["expiresOn"] === "string" &&
  (value["token"] === null ||
    (isRecord(value["token"]) && typeof value["token"]["label"] === "string"));

export const isSigningCertificates = (
  value: unknown,
): value is SigningCertificates =>
  isRecord(value) &&
  LISTING_STATES.some((state) => state === value["state"]) &&
  Array.isArray(value["identities"]) &&
  value["identities"].every(isCertificate);
