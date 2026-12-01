import { timingSafeEqual } from "node:crypto";

import { sha256Base64Url, sha256Bytes } from "@stll/sha256/node";

/**
 * How Better Auth's email OTP plugin stores a code: its unpadded base64url
 * SHA-256 (`storeOTP: "hashed"`). stella's own reads of an email code and its
 * confirmation codes use the same form, so no verification row holds a code.
 */
export const EMAIL_OTP_STORAGE = "hashed";

export const hashStoredCode = (code: string): string => sha256Base64Url(code);

/** Compares a submitted code with a stored hash in constant time. */
export const storedCodeMatches = (code: string, stored: string): boolean =>
  timingSafeEqual(sha256Bytes(hashStoredCode(code)), sha256Bytes(stored));
