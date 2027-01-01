/**
 * The device keys a link may hold, by JOSE name; the API verifies proofs of
 * each. The server names the one a new link takes, which is the first unless
 * its operator set `DESKTOP_LINK_KEY_ALGORITHM`.
 */
export const DESKTOP_LINK_KEY_ALGORITHMS = ["ML-DSA-65", "ES256"] as const;

export type DesktopLinkKeyAlgorithm =
  (typeof DESKTOP_LINK_KEY_ALGORITHMS)[number];

/** What the desktop reads before it makes the key of a new link. */
export type DesktopLinkOptions = { keyAlgorithm: DesktopLinkKeyAlgorithm };
