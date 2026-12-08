/**
 * The inline script element that starts a document's session read (see
 * `boot-prefetch.ts`). Only the root document imports it, so the auth
 * client's module graph never carries the script text.
 */
import { AUTH_REQUEST_TIMEOUT_MS, sessionReadUrl } from "@/boot-prefetch";
import {
  SESSION_CHANNEL_NAME,
  SESSION_SIGNAL_KEY,
} from "@/lib/account/session-signal";
import { sameOriginAuthBaseUrl } from "@/lib/api-origins";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";

// Raw bytes, so the server and client bundles render the same script text
// and hydration compares equal strings; the file is type-checked as a script.
import bootSessionScriptSource from "./session-read-init.js?raw";

type BootSessionScriptOptions = {
  sessionUrl: string;
  acceptLanguage: string;
};

/** The script element that starts the read, with the request it sends. */
export const bootSessionScriptProps = ({
  sessionUrl,
  acceptLanguage,
}: BootSessionScriptOptions) => ({
  // Request values travel in data attributes, which React escapes.
  // safe-html: a source file's own bytes, imported raw at build time.
  dangerouslySetInnerHTML: { __html: bootSessionScriptSource },
  "data-session-url": sessionUrl,
  "data-accept-language": acceptLanguage,
  "data-timeout-ms": AUTH_REQUEST_TIMEOUT_MS,
  "data-session-channel": SESSION_CHANNEL_NAME,
  "data-session-signal-key": SESSION_SIGNAL_KEY,
});

type DocumentBootSessionOptions = {
  pathname: string;
  acceptLanguage: string;
};

/**
 * The script a document runs to start its session read, if any: only a
 * client-rendered document, and only when the browser calls auth on the web
 * app's own origin (`VITE_BROWSER_API_URL` is its `/api` mount).
 */
export const documentBootSessionScript = ({
  pathname,
  acceptLanguage,
}: DocumentBootSessionOptions) => {
  const authBaseUrl = sameOriginAuthBaseUrl();
  return isPublicSsrPath(pathname) || authBaseUrl === undefined
    ? undefined
    : bootSessionScriptProps({
        sessionUrl: sessionReadUrl(authBaseUrl),
        acceptLanguage,
      });
};
