/**
 * Client-safe metadata for the inline boot session script element. Keeping
 * this separate from `session-read-script.ts` lets the browser hydrate the
 * `<script>` tag with `suppressHydrationWarning` without bundling the raw
 * `session-read-init.js` source into the client startup chunk.
 */
import { AUTH_REQUEST_TIMEOUT_MS, sessionReadUrl } from "@/boot-prefetch";
import {
  SESSION_CHANNEL_NAME,
  SESSION_SIGNAL_KEY,
} from "@/lib/account/session-signal";
import { sameOriginAuthBaseUrl } from "@/lib/api-origins";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";

export type BootSessionScriptOptions = {
  sessionUrl: string;
  acceptLanguage: string;
};

export type DocumentBootSessionOptions = {
  pathname: string;
  acceptLanguage: string;
};

export const bootSessionScriptAttributes = ({
  sessionUrl,
  acceptLanguage,
}: BootSessionScriptOptions) => ({
  "data-session-url": sessionUrl,
  "data-accept-language": acceptLanguage,
  "data-timeout-ms": AUTH_REQUEST_TIMEOUT_MS,
  "data-session-channel": SESSION_CHANNEL_NAME,
  "data-session-signal-key": SESSION_SIGNAL_KEY,
});

export const documentBootSessionPlaceholder = ({
  pathname,
  acceptLanguage,
}: DocumentBootSessionOptions) => {
  const authBaseUrl = sameOriginAuthBaseUrl();
  return isPublicSsrPath(pathname) || authBaseUrl === undefined
    ? undefined
    : {
        // safe-html: empty client placeholder; server HTML is kept via suppressHydrationWarning.
        dangerouslySetInnerHTML: { __html: "" },
        ...bootSessionScriptAttributes({
          sessionUrl: sessionReadUrl(authBaseUrl),
          acceptLanguage,
        }),
      };
};
