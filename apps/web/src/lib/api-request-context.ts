import { sleep } from "@stll/concurrency/sleep";

import { getFormattingLocale, getMessageLocale } from "@/i18n/i18n-store";
import {
  ssrApiHeaders,
  ssrPageReaderHeaders,
} from "@/lib/account/ssr-api-headers";
import { getAnalyticsSessionId } from "@/lib/analytics/provider";
import { getSimulateSlowLoadDelayMs } from "@/lib/dev-store";

const FORMATTING_LOCALE_HEADER = "x-stella-formatting-locale";

export const waitForSimulatedApiDelay = async (): Promise<void> => {
  const delayMs = getSimulateSlowLoadDelayMs();
  if (delayMs <= 0) {
    return;
  }
  await sleep(delayMs);
};

export const getApiRequestHeaders = (): Record<string, string> => {
  if (typeof window === "undefined") {
    return {
      ...ssrApiHeaders(),
      ...ssrPageReaderHeaders(),
      "Accept-Language": getMessageLocale(),
      [FORMATTING_LOCALE_HEADER]: getFormattingLocale(),
    };
  }

  const result: Record<string, string> = {
    "Accept-Language": getMessageLocale(),
    [FORMATTING_LOCALE_HEADER]: getFormattingLocale(),
  };
  const sessionId = getAnalyticsSessionId();
  if (sessionId) {
    result["x-posthog-session-id"] = sessionId;
  }
  return result;
};
