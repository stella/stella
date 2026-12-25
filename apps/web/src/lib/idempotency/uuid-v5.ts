import { panic } from "better-result";

import { sha1Bytes } from "@stll/sha256/sha1";

import { formatUuidBytes, type Uuid } from "@/lib/uuid";

const ANY_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const HEX_DIGITS = "0123456789abcdef";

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
