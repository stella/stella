import { panic } from "better-result";

import { PRODUCTION_STELLA_ORIGINS } from "@stll/api-contract/browser-control";
import {
  HOSTED_STELLA_ORIGINS,
  STAGING_STELLA_ORIGINS,
} from "@stll/browser-page/stella-origins";

import { buildMode, rawStellaOrigins } from "./env";

export const STELLA_ORIGIN_QUERY = "stella-toolbar-origin";

const STAGING_BUILD_MODE = "staging";

/** Local stella dev servers; only development and e2e builds trust them. */
const LOOPBACK_STELLA_MATCHES = [
  "http://localhost/*",
  "http://127.0.0.1/*",
] as const;

const LOOPBACK_TRUSTING_BUILD_MODES = new Set(["development", "e2e"]);

export const buildTrustsLoopback = (mode: string | undefined): boolean =>
  mode !== undefined && LOOPBACK_TRUSTING_BUILD_MODES.has(mode);

/**
 * Parses the build-time `STELLA_EXTENSION_ORIGINS` list (comma-separated exact
 * HTTPS origins). Self-hosters set it to their own app origin; unset means the
 * hosted origins of the build mode: staging for the `staging` build,
 * production for every other one. A malformed entry fails the build rather
 * than silently widening or narrowing the bridge.
 */
export const parseTrustedOriginList = (
  raw: string | undefined,
  mode: string | undefined,
): readonly string[] => {
  if (raw === undefined || raw.trim() === "") {
    return mode === STAGING_BUILD_MODE
      ? STAGING_STELLA_ORIGINS
      : PRODUCTION_STELLA_ORIGINS;
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const url = new URL(entry);
      if (url.protocol !== "https:" || url.origin !== entry) {
        return panic(
          `STELLA_EXTENSION_ORIGINS entries must be exact HTTPS origins: ${entry}`,
        );
      }
      return url.origin;
    });
};

type StellaOriginTrustOptions = {
  hostedOrigins: readonly string[];
  trustLoopback: boolean;
};

export const createStellaOriginTrust = ({
  hostedOrigins,
  trustLoopback,
}: StellaOriginTrustOptions) => {
  const hosted = new Set(hostedOrigins);
  return {
    contentScriptMatches: [
      ...[...hosted].map((origin) => `${origin}/*`),
      ...(trustLoopback ? LOOPBACK_STELLA_MATCHES : []),
    ],
    // Every hosted stella, trusted or not, stays out of the controlled tab.
    hostnames: [
      ...new Set(
        [...hosted, ...HOSTED_STELLA_ORIGINS].map(
          (origin) => new URL(origin).hostname,
        ),
      ),
    ],
    originFromUrl: (rawUrl: string): string | null => {
      try {
        const url = new URL(rawUrl);
        if (hosted.has(url.origin)) {
          return url.origin;
        }
        if (
          trustLoopback &&
          url.protocol === "http:" &&
          (url.hostname === "localhost" || url.hostname === "127.0.0.1")
        ) {
          return url.origin;
        }
        return null;
      } catch {
        return null;
      }
    },
  };
};

const trustedOrigins = parseTrustedOriginList(rawStellaOrigins, buildMode);

const stellaOriginTrust = createStellaOriginTrust({
  hostedOrigins: trustedOrigins,
  trustLoopback: buildTrustsLoopback(buildMode),
});

/** The configured stella the popup opens when no stella tab is open. */
export const STELLA_START_ORIGIN: string | undefined = trustedOrigins.at(0);

export const STELLA_CONTENT_SCRIPT_MATCHES =
  stellaOriginTrust.contentScriptMatches;

/** Hosts of the configured and hosted stella origins; never loaded under control. */
export const STELLA_HOSTNAMES = stellaOriginTrust.hostnames;

export const trustedStellaOriginFromUrl = stellaOriginTrust.originFromUrl;
