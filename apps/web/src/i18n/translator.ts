import type { ReactNode } from "react";

import { panic } from "better-result";
import { createTranslator } from "use-intl/core";
import type {
  Formats,
  IntlConfig,
  MarkupTranslationValues,
  RichTranslationValues,
  TranslationValues,
} from "use-intl/core";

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

const createFullTranslator = ({
  locale,
  messages,
  handlers,
}: {
  locale: string;
  messages: LocaleMessages;
  handlers: IntlErrorHandlers;
}) => createTranslator({ locale, messages, ...handlers });

type CoreTranslator = ReturnType<typeof createCoreTranslator>;
type FullTranslator = ReturnType<typeof createFullTranslator>;
type FullTranslationKey = Parameters<FullTranslator>[0];

const DOMAIN_OF_TOP_KEY: Readonly<Record<string, MessageDomain>> =
  MESSAGE_DOMAIN_OF_TOP_KEY;

/** The catalog domain a message key belongs to, read from namespaces.json. */
export const messageDomainOf = (key: string): MessageDomain | "unmapped" =>
  DOMAIN_OF_TOP_KEY[key.split(".", 1).at(0) ?? ""] ?? "unmapped";

const isCoreKeyName = (name: string): name is CoreTranslationKey =>
  messageDomainOf(name) === "core";

/** The key as a `core` key, or null when it belongs to another domain. */
const coreTranslationKeyOf = (
  key: FullTranslationKey,
): CoreTranslationKey | null => {
  // Narrowing the whole-catalog key union would make the checker filter every
  // key of the catalog; narrowing its name as a string costs nothing.
  const name: string = key;
  return isCoreKeyName(name) ? name : null;
};

/**
 * The full translator before a locale is ready: a `core` key resolves from
 * the shell's `core` domain, any other key is a missing message (`missing`
 * has no catalog), which panics in development and tests and is reported in
 * production (`@/i18n/intl-errors`).
 */
const createShellFullTranslator = (
  core: CoreTranslator,
  missing: FullTranslator,
): FullTranslator =>
  Object.assign(
    (
      key: FullTranslationKey,
      values?: TranslationValues,
      formats?: Formats,
    ): string => {
      const coreKey = coreTranslationKeyOf(key);
      return coreKey === null
        ? missing(key, values, formats)
        : core(coreKey, values, formats);
    },
    {
      rich: (
        key: FullTranslationKey,
        values?: RichTranslationValues,
        formats?: Formats,
      ): ReactNode => {
        const coreKey = coreTranslationKeyOf(key);
        return coreKey === null
          ? missing.rich(key, values, formats)
          : core.rich(coreKey, values, formats);
      },
      markup: (
        key: FullTranslationKey,
        values?: MarkupTranslationValues,
        formats?: Formats,
      ): string => {
        const coreKey = coreTranslationKeyOf(key);
        return coreKey === null
          ? missing.markup(key, values, formats)
          : core.markup(coreKey, values, formats);
      },
      raw: (key: FullTranslationKey): unknown => {
        const coreKey = coreTranslationKeyOf(key);
        return coreKey === null ? missing.raw(key) : core.raw(coreKey);
      },
      has: (key: FullTranslationKey): boolean => {
        const coreKey = coreTranslationKeyOf(key);
        return coreKey === null ? missing.has(key) : core.has(coreKey);
      },
    },
  );

/**
 * The translators for one catalog state. The core translator reads the
 * `core` domain, which the shell holds, so it is valid before any locale
 * loads; a key outside `core` does not compile against it. The full
 * translator reads the whole catalog; before a locale is ready it resolves
 * only `core` keys (`createShellFullTranslator`). Code that may run before
 * the root has loaded a locale uses the core translator, so a key outside
 * `core` fails to compile instead of at runtime.
 *
 * The handlers come from the caller: their telemetry owner imports modules
 * that import this one, so importing them here would close a cycle.
 */
export const createTranslators = (
  catalog: TranslatorCatalog,
  handlers: IntlErrorHandlers,
) => {
  switch (catalog.status) {
    case "shell": {
      const core = createCoreTranslator({
        locale: "en",
        messages: shellMessages,
        handlers,
      });
      // No messages: every lookup through it is a missing message.
      const missing: FullTranslator = createTranslator({
        locale: "en",
        ...handlers,
      });
      return {
        locale: "en",
        core,
        full: createShellFullTranslator(core, missing),
      };
    }
    case "ready":
      return {
        locale: catalog.locale,
        core: createCoreTranslator({
          locale: catalog.locale,
          messages: catalog.messages,
          handlers,
        }),
        full: createFullTranslator({
          locale: catalog.locale,
          messages: catalog.messages,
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
 * Translates any key of the whole catalog. Before the root has loaded a
 * locale only `core` keys resolve; any other is a reported missing message.
 */
export const getTranslator = () => installedTranslators().full;

/**
 * The locale the translators write numbers in, region and digits included. For
 * modules `@/i18n/i18n-store` imports; others read `getFormattingLocale` there.
 */
export const getTranslatorLocale = () => installedTranslators().locale;

export const setTranslators = (next: Translators): void => {
  installed = next;
};
