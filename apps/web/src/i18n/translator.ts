import { panic } from "better-result";
import { createTranslator } from "use-intl/core";
import type { IntlConfig } from "use-intl/core";

import { MESSAGE_DOMAIN_OF_TOP_KEY } from "@/i18n/langs/loaders.gen";
import type { MessageDomain } from "@/i18n/langs/loaders.gen";
import { shellMessages } from "@/i18n/shell-messages";
import type { CoreMessages, LocaleMessages } from "@/i18n/shell-messages";
import type { CoreTranslationKey } from "@/i18n/types";

type IntlErrorHandlers = Required<
  Pick<IntlConfig, "onError" | "getMessageFallback">
>;

/** What the translators read: the shell, or one locale's whole catalog. */
type TranslatorCatalog =
  | { status: "shell" }
  | { status: "ready"; locale: string; messages: LocaleMessages };

type CoreTranslatorOptions = {
  locale: string;
  messages: CoreMessages;
  handlers: IntlErrorHandlers;
};

const createCoreTranslator = ({
  locale,
  messages,
  handlers,
}: CoreTranslatorOptions) =>
  createTranslator({ locale, messages, ...handlers });

type FullTranslatorOptions = {
  locale: string;
  // No messages is the shell: the full catalog is not loaded yet.
  catalog: { messages: LocaleMessages } | { messages?: never };
  handlers: IntlErrorHandlers;
};

const createFullTranslator = ({
  locale,
  catalog,
  handlers,
}: FullTranslatorOptions) =>
  createTranslator({ locale, ...catalog, ...handlers });

/**
 * The translators for one catalog state. The core translator reads the
 * `core` domain, which the shell holds, so it is valid before any locale
 * loads; a key outside `core` does not compile against it. The full
 * translator reads the whole catalog: on the shell it has none, so every
 * lookup is a missing message, which panics in development and tests and is
 * reported in production (`@/i18n/intl-errors`). Code that may run before
 * the root has loaded a locale uses the core translator.
 *
 * The handlers come from the caller: their telemetry owner imports modules
 * that import this one, so importing them here would close a cycle.
 */
export const createTranslators = (
  catalog: TranslatorCatalog,
  handlers: IntlErrorHandlers,
) => {
  switch (catalog.status) {
    case "shell":
      return {
        core: createCoreTranslator({
          locale: "en",
          messages: shellMessages,
          handlers,
        }),
        full: createFullTranslator({ locale: "en", catalog: {}, handlers }),
      };
    case "ready":
      return {
        core: createCoreTranslator({
          locale: catalog.locale,
          messages: catalog.messages,
          handlers,
        }),
        full: createFullTranslator({
          locale: catalog.locale,
          catalog: { messages: catalog.messages },
          handlers,
        }),
      };
    default:
      catalog satisfies never;
      return panic(`Unhandled translator catalog: ${String(catalog)}`);
  }
};

export type Translators = ReturnType<typeof createTranslators>;

let installed: Translators | undefined;

const installedTranslators = (): Translators =>
  installed ??
  panic(
    "No translators are installed: `@/i18n/i18n-store` installs them when it loads.",
  );

/** Translates `core` keys: valid before the root has loaded a locale. */
export const getCoreTranslator = () => installedTranslators().core;

/**
 * Translates any key of the whole catalog. Valid once the root has loaded a
 * locale; before that every lookup is a reported missing message.
 */
export const getTranslator = () => installedTranslators().full;

export const setTranslators = (next: Translators): void => {
  installed = next;
};

const DOMAIN_OF_TOP_KEY: Readonly<Record<string, MessageDomain>> =
  MESSAGE_DOMAIN_OF_TOP_KEY;

/** The catalog domain a message key belongs to, read from namespaces.json. */
export const messageDomainOf = (key: string): MessageDomain | "unmapped" =>
  DOMAIN_OF_TOP_KEY[key.split(".", 1).at(0) ?? ""] ?? "unmapped";

const isCoreTranslationKey = (key: string): key is CoreTranslationKey =>
  messageDomainOf(key) === "core";

/**
 * The key as a `core` key, which resolves before a locale is ready, or null
 * when it belongs to another domain. Narrowing a whole-catalog key directly
 * would make the checker filter every key of the catalog.
 */
export const coreTranslationKeyOf = (key: string): CoreTranslationKey | null =>
  isCoreTranslationKey(key) ? key : null;
