import { panic } from "better-result";
import { createTranslator } from "use-intl/core";
import type { IntlConfig } from "use-intl/core";

import { shellMessages } from "@/i18n/shell-messages";

type IntlErrorHandlers = Required<
  Pick<IntlConfig, "onError" | "getMessageFallback">
>;

// The handlers come from the caller: their telemetry owner imports modules
// that import this one, so importing them here would close a cycle.
export const createShellTranslator = (handlers: IntlErrorHandlers) =>
  createTranslator({ locale: "en", messages: shellMessages, ...handlers });

type AppTranslator = ReturnType<typeof createShellTranslator>;

let translator: AppTranslator | undefined;

export const getTranslator = (): AppTranslator =>
  translator ??
  panic(
    "No translator is installed: `@/i18n/i18n-store` installs one when it loads.",
  );

export const setTranslator = (next: AppTranslator): void => {
  translator = next;
};
