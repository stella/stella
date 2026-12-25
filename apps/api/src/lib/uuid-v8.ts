import { panic } from "better-result";

const VARIANTS = ["8", "9", "a", "b"] as const;

/**
 * A SHA-256 hex digest as a UUIDv8, which reserves its bits for the
 * application: the same digest always gives the same id, and 122 bits of it
 * are kept.
 */
export const uuidV8FromSha256Hex = (digest: string): string => {
  const variant =
    VARIANTS.at(Number.parseInt(digest.slice(16, 17), 16) % 4) ??
    panic("SHA-256 digest must have a UUID variant nibble");
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
};
