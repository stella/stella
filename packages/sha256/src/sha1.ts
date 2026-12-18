import { sha1 } from "@noble/hashes/legacy.js";

/** Synchronous FIPS 180-4 SHA-1 for non-cryptographic identifiers such as RFC 9562 UUIDv5. */
export const sha1Bytes = (input: Uint8Array): Uint8Array => sha1(input);
