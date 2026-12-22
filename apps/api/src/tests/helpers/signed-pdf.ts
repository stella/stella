import { panic } from "better-result";

import { sha256Bytes as hashSha256Bytes } from "@stll/sha256/browser";

// These independent uploads contain public certificates only. The test keys
// used to sign them were discarded. Integrity checks do not require trust.
type SignedFixture =
  | "scan"
  | "text"
  | "double"
  | "drop-sig-flags"
  | "inherit-signature-value"
  | "remove-signature-field"
  | "need-appearances"
  | "drop-perms"
  | `certify-${0 | 1 | 2 | 3 | 7 | null}`
  | `text-certify-${1 | 2 | 3 | null}`
  | `text-lock-${1 | 2 | 3}`;

const readFixture = async (name: SignedFixture | "owner" | "user") =>
  await Bun.file(
    new URL(`../fixtures/signed/${name}.pdf`, import.meta.url),
  ).bytes();

export const signedPdfFixture = async (name: SignedFixture) =>
  await readFixture(name);

export const createEncryptedPdf = async (userPassword?: string) => {
  if (userPassword !== undefined && userPassword !== "fixture-user") {
    return panic("Unknown PDF fixture password");
  }
  return await readFixture(userPassword === undefined ? "owner" : "user");
};

const concat = (parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const BYTE_RANGE = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/gu;
// messageDigest attribute: its OID, then SET { OCTET STRING (32 bytes) }.
const MESSAGE_DIGEST_PREFIX = Uint8Array.of(
  0x06,
  0x09,
  0x2a,
  0x86,
  0x48,
  0x86,
  0xf7,
  0x0d,
  0x01,
  0x09,
  0x04,
  0x31,
  0x22,
  0x04,
  0x20,
);

const indexOf = (haystack: Uint8Array, needle: Uint8Array): number => {
  for (let start = 0; start <= haystack.length - needle.length; start += 1) {
    if (needle.every((byte, offset) => haystack[start + offset] === byte)) {
      return start;
    }
  }
  return -1;
};

const hexToBytes = (hex: string) =>
  Uint8Array.from(hex.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16));

export type SignatureIntegrity = {
  /** End offset of the revision the signature covers. */
  coveredLength: number;
  /** SHA-256 over the ByteRange equals the digest the signer signed. */
  digestMatches: boolean;
};

/**
 * Reads every signature's ByteRange out of the raw file and recomputes the
 * digest it covers against the CMS messageDigest attribute. A rewrite that
 * moved, re-encoded or dropped any covered byte fails here, which is exactly
 * what a PDF reader reports as a broken signature.
 */
export const readSignatureIntegrity = async (
  bytes: Uint8Array,
): Promise<SignatureIntegrity[]> => {
  const text = new TextDecoder("latin1").decode(bytes);
  return await Promise.all(
    Array.from(text.matchAll(BYTE_RANGE), async (match) => {
      const [start = 0, firstLength = 0, second = 0, secondLength = 0] = match
        .slice(1, 5)
        .map(Number);
      const covered = concat([
        bytes.subarray(start, start + firstLength),
        bytes.subarray(second, second + secondLength),
      ]);
      const contentsHex = text
        .slice(start + firstLength, second)
        .replace(/[<>\s]/gu, "");
      const cms = hexToBytes(contentsHex);
      const at = indexOf(cms, MESSAGE_DIGEST_PREFIX);
      const signedDigest =
        at === -1
          ? new Uint8Array()
          : cms.subarray(
              at + MESSAGE_DIGEST_PREFIX.length,
              at + MESSAGE_DIGEST_PREFIX.length + 32,
            );
      const actualDigest = new Uint8Array(await hashSha256Bytes(covered));
      return {
        coveredLength: second + secondLength,
        digestMatches:
          signedDigest.length === 32 &&
          actualDigest.every((byte, index) => byte === signedDigest[index]),
      };
    }),
  );
};
