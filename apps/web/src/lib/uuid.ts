import { panic, Result } from "better-result";

import { sha1Bytes } from "@stll/sha256/sha1";
import { Temporal } from "@stll/time";

type Uuid = `${string}-${string}-${string}-${string}-${string}`;

const ANY_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const HEX: readonly string[] = Array.from({ length: 256 }, (_, index) =>
  index.toString(16).padStart(2, "0"),
);

const HEX_DIGITS = "0123456789abcdef";

const formatUuidBytes = (bytes: Uint8Array): Uuid => {
  const b = (index: number): string => HEX[bytes[index] ?? 0] ?? "00";
  return `${b(0)}${b(1)}${b(2)}${b(3)}-${b(4)}${b(5)}-${b(6)}${b(7)}-${b(8)}${b(9)}-${b(10)}${b(11)}${b(12)}${b(13)}${b(14)}${b(15)}`;
};

const parseUuidBytes = (uuid: string): Uint8Array => {
  if (!ANY_UUID_PATTERN.test(uuid)) {
    panic(`Invalid UUID namespace: ${uuid}`);
  }
  const hex = uuid.replaceAll("-", "").toLowerCase();
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) {
    const high = HEX_DIGITS.indexOf(hex.at(index * 2) ?? "");
    const low = HEX_DIGITS.indexOf(hex.at(index * 2 + 1) ?? "");
    bytes[index] = high * 16 + low;
  }
  return bytes;
};

const MAX_TIMESTAMP_MS = 281_474_976_710_655;
const MAX_SUB_MS_SEQUENCE = 4095;
let lastV7TimestampMs = -1;
let lastV7Sequence = 0;

/** Create a time-ordered RFC 9562 UUIDv7 in browser, SSR, and test runtimes. */
export const createUuid = (): Uuid => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const nowMs = Math.min(
    MAX_TIMESTAMP_MS,
    Math.max(0, Temporal.Now.instant().epochMilliseconds),
  );

  let timestampMs = nowMs;
  let sequence: number;
  if (timestampMs > lastV7TimestampMs) {
    // Seed the 12-bit rand_a counter from cryptographic entropy on each new ms.
    sequence = ((bytes[6] ?? 0) % 16) * 256 + (bytes[7] ?? 0);
  } else {
    timestampMs = lastV7TimestampMs;
    sequence = lastV7Sequence + 1;
    if (sequence > MAX_SUB_MS_SEQUENCE) {
      if (timestampMs >= MAX_TIMESTAMP_MS) {
        panic("UUIDv7 48-bit timestamp exhausted");
      }
      timestampMs += 1;
      sequence = 0;
    }
  }
  lastV7TimestampMs = timestampMs;
  lastV7Sequence = sequence;

  // 48-bit big-endian Unix timestamp in milliseconds (bytes 0..5).
  let remaining = timestampMs;
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = remaining % 256;
    remaining = Math.floor(remaining / 256);
  }

  // Version 7 (0x70) + 12-bit monotonic sequence.
  bytes[6] = 0x70 + Math.floor(sequence / 256);
  bytes[7] = sequence % 256;

  // RFC 9562 variant (0b10).
  bytes[8] = 0x80 + ((bytes[8] ?? 0) % 64);

  return formatUuidBytes(bytes);
};

const RANDOM_VALUE_BYTES = 16;

/** Create an unpredictable RFC 9562 UUIDv4 nonce for protocols that require UUID syntax. */
export const createRandomUuid = (): Uuid => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = 0x40 + ((bytes[6] ?? 0) % 16);
  bytes[8] = 0x80 + ((bytes[8] ?? 0) % 64);
  return formatUuidBytes(bytes);
};

/** Create a deterministic RFC 9562 UUIDv5 from a UTF-8 name and namespace UUID. */
export const createUuidV5 = (name: string, namespace: Uuid): Uuid => {
  const namespaceBytes = parseUuidBytes(namespace);
  const nameBytes = new TextEncoder().encode(name);
  const input = new Uint8Array(namespaceBytes.length + nameBytes.length);
  input.set(namespaceBytes, 0);
  input.set(nameBytes, namespaceBytes.length);

  const bytes = sha1Bytes(input).subarray(0, 16);
  bytes[6] = 0x50 + ((bytes[6] ?? 0) % 16);
  bytes[8] = 0x80 + ((bytes[8] ?? 0) % 64);
  return formatUuidBytes(bytes);
};

/** Create a full-entropy value for nonces and other opaque uniqueness tokens. */
export const createRandomValue = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(RANDOM_VALUE_BYTES));
  let value = "";
  for (const byte of bytes) {
    value += HEX[byte] ?? "00";
  }
  return value;
};

let ephemeralSequence = 0;

/** Non-security marker identity, including when browser cryptography is blocked. */
export const createEphemeralId = (): string => {
  const randomValue = Result.try(createRandomValue);
  if (randomValue.isOk()) {
    return randomValue.value;
  }
  ephemeralSequence += 1;
  return `ephemeral-${Temporal.Now.instant().epochMilliseconds.toString(36)}-${ephemeralSequence.toString(36)}-${Math.random().toString(36).slice(2)}`;
};
