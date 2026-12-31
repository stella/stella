import type { OAuthConsentInfo } from "@/lib/oauth-provider";

const isLoopbackHost = (host: string): boolean => {
  const url = URL.parse(`http://${host}`);
  if (!url || url.host !== host || url.username || url.password) {
    return false;
  }
  return (
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/u.test(url.hostname)
  );
};

export const isLoopbackRedirectUri = (redirectUri: string): boolean => {
  const url = URL.parse(redirectUri);
  return Boolean(
    url &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password &&
    isLoopbackHost(url.host),
  );
};

/** Where the app gets its answer: the requested address, else the registered ones. */
export const oauthReturnAddresses = (
  info: OAuthConsentInfo,
  redirectUri: string | null,
): readonly string[] => {
  const requested = redirectUri === null ? null : URL.parse(redirectUri);
  if (requested === null) {
    return info.redirectTargets;
  }
  // The same words the server uses for a registered address: the host, or the
  // scheme (with its authority, if any) an app on the device answers to.
  return requested.protocol === "https:" || requested.protocol === "http:"
    ? [requested.host]
    : [`${requested.protocol}${requested.host ? `//${requested.host}` : ""}`];
};

/** An address the system hands to an installed app: a scheme of its own. */
const isAppAddress = (address: string): boolean =>
  address.endsWith(":") || address.includes("://");

/** Prefer the requested redirect; a client may register both local and hosted destinations. */
export const classifyOAuthDestination = (
  info: OAuthConsentInfo,
  redirectUri: string | null,
): "loopback" | "app" | "hosted" => {
  const addresses = oauthReturnAddresses(info, redirectUri);
  if (addresses.length > 0 && addresses.every(isAppAddress)) {
    return "app";
  }
  if (redirectUri !== null) {
    return isLoopbackRedirectUri(redirectUri) ? "loopback" : "hosted";
  }
  return info.redirectTargets.length > 0 &&
    info.redirectTargets.every(isLoopbackHost)
    ? "loopback"
    : "hosted";
};
