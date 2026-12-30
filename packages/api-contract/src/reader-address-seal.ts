/**
 * The address of the reader a page is built for, sealed by the web server for
 * the API: a built page's public reads are charged to its reader, not to the
 * web server. Both halves live here, so what one writes the other can open.
 *
 * The key is derived from the value the edge adds to every request it passes
 * on, so only a server behind the edge can write a seal the API opens.
 */
import { Result } from "better-result";
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { isIP } from "node:net";

export const READER_SEAL_HEADER = "x-stella-reader";

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_LABEL = "stella:reader-address:v1";

/** Long enough for a read that waits its turn, too short to be kept. */
const MAX_SEAL_AGE_MS = 60_000;

// A time, a separator and the longest spelling of an address, with nonce and
// tag, take 116 characters. Anything longer is not decoded at all.
const MAX_SEAL_LENGTH = 128;

const SEAL_PATTERN = /^[\w-]+$/u;
const CONTENT_PATTERN = /^(?<sealedAt>\d{1,15}) (?<address>[\d.:a-f]+)$/iu;

const keyOf = (secret: string) =>
  Buffer.from(hkdfSync("sha256", secret, "", KEY_LABEL, KEY_BYTES));

type SealReaderAddressOptions = {
  address: string;
  nowMs: number;
  secret: string;
};

export const sealReaderAddress = ({
  address,
  nowMs,
  secret,
}: SealReaderAddressOptions): string => {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, keyOf(secret), nonce);
  return Buffer.concat([
    nonce,
    cipher.update(`${Math.trunc(nowMs)} ${address}`, "utf-8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64url");
};

const openWith = (sealed: Buffer, secret: string): string | null => {
  const decipher = createDecipheriv(
    ALGORITHM,
    keyOf(secret),
    sealed.subarray(0, NONCE_BYTES),
    { authTagLength: TAG_BYTES },
  );
  decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
  return Result.try(() =>
    Buffer.concat([
      decipher.update(sealed.subarray(NONCE_BYTES, -TAG_BYTES)),
      decipher.final(),
    ]).toString("utf-8"),
  ).unwrapOr(null);
};

type OpenReaderAddressOptions = {
  nowMs: number;
  seal: string | null;
  /** The values the edge may add: the current one and the one before it. */
  secrets: readonly string[];
};

/** The sealed address, or `null` for anything but a fresh seal of ours. */
export const openReaderAddress = ({
  nowMs,
  seal,
  secrets,
}: OpenReaderAddressOptions): string | null => {
  if (
    seal === null ||
    seal.length > MAX_SEAL_LENGTH ||
    !SEAL_PATTERN.test(seal)
  ) {
    return null;
  }
  const sealed = Buffer.from(seal, "base64url");
  if (sealed.length <= NONCE_BYTES + TAG_BYTES) {
    return null;
  }
  for (const secret of secrets) {
    const content = openWith(sealed, secret);
    if (content === null) {
      continue;
    }
    const { sealedAt, address } = CONTENT_PATTERN.exec(content)?.groups ?? {};
    return address !== undefined &&
      isIP(address) !== 0 &&
      Math.abs(nowMs - Number(sealedAt)) <= MAX_SEAL_AGE_MS
      ? address
      : null;
  }
  return null;
};
