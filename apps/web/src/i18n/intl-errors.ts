import { panic, TaggedError } from "better-result";
import { IntlErrorCode } from "use-intl/core";
import type { IntlConfig } from "use-intl/core";

import { MESSAGE_DOMAIN_OF_TOP_KEY } from "@/i18n/langs/loaders.gen";
import type { MessageDomain } from "@/i18n/langs/loaders.gen";
import { getAnalytics } from "@/lib/analytics/provider";

/** A message the rendered catalog does not hold. */
export class MissingMessageError extends TaggedError("MissingMessageError")<{
  message: string;
  key: string;
  domain: MessageDomain | "unmapped";
  locale: string;
}> {}

const DOMAIN_OF_TOP_KEY: Readonly<Record<string, MessageDomain>> =
  MESSAGE_DOMAIN_OF_TOP_KEY;

const FAILS_LOUDLY = import.meta.env.DEV || import.meta.env.NODE_ENV === "test";

/** The catalog domain a message key belongs to, read from namespaces.json. */
export const messageDomainOf = (key: string): MessageDomain | "unmapped" =>
  DOMAIN_OF_TOP_KEY[key.split(".", 1).at(0) ?? ""] ?? "unmapped";

// One report per locale and key for the page's lifetime: a missing key
// misses on every render.
const reportedMissing = new Set<string>();

/** Reports a missing message to telemetry, once per locale and key. */
export const reportMissingMessage = (missing: MissingMessageError): void => {
  const id = `${missing.locale}\u0000${missing.key}`;
  if (reportedMissing.has(id)) {
    return;
  }
  reportedMissing.add(id);
  getAnalytics().captureError(missing, {
    fingerprintKey: `intlMissingMessage:${encodeURIComponent(missing.key)}`,
    scope: { type: "handler", handlerId: "intl:missingMessage" },
  });
};

type IntlErrorHandlers = Required<
  Pick<IntlConfig, "onError" | "getMessageFallback">
>;

/**
 * The one error policy for every IntlProvider and createTranslator in the
 * app. A missing message is a bug (a domain the view needs was not loaded,
 * or a key that does not exist): development and tests panic with the key,
 * its domain and the locale; production reports it and renders nothing
 * rather than the raw key path. Other intl errors are reported and keep
 * use-intl's fallback.
 */
export const intlErrorHandlers = (locale: string): IntlErrorHandlers => ({
  onError: (error) => {
    // Reported with its key by getMessageFallback, which use-intl calls next.
    if (error.code === IntlErrorCode.MISSING_MESSAGE) {
      return;
    }
    getAnalytics().captureError(error, {
      fingerprintKey: `intl:${error.code}`,
      scope: { type: "handler", handlerId: "intl:error" },
    });
  },
  getMessageFallback: ({ error, key, namespace }) => {
    const path = namespace === undefined ? key : `${namespace}.${key}`;
    if (error.code !== IntlErrorCode.MISSING_MESSAGE) {
      return path;
    }
    const domain = messageDomainOf(path);
    const missing = new MissingMessageError({
      message: `Message "${path}" (domain "${domain}") is not loaded for locale "${locale}".`,
      key: path,
      domain,
      locale,
    });
    if (FAILS_LOUDLY) {
      return panic(missing.message, missing);
    }
    reportMissingMessage(missing);
    return "";
  },
});
