import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { panic } from "better-result";
import { IntlProvider, useLocale } from "use-intl";

import {
  getUiLocaleDirection,
  isUiLocale,
  resolveUiLocale,
} from "@stll/locales";
import type { UiLocale } from "@stll/locales";
import { DialogProvider } from "@stll/ui/dialog";

import en from "./langs/en.json";

/** The desktop ships the same UI locales as the web app; `@stll/locales` is
 *  the only list, so neither side can gain or lose a language alone. */
export type SupportedLanguage = UiLocale;

// Presentation order for the language picker: English first, then by locale
// tag. Membership is checked against the shared set below, so only the order
// is local; message lookup is keyed, so the order is cosmetic.
export const SUPPORTED_LANGUAGES = [
  "en",
  "ar",
  "cs",
  "de",
  "es",
  "et",
  "fr",
  "hu",
  "it",
  "lt",
  "lv",
  "pl",
  "pt-BR",
  "sk",
] as const satisfies readonly SupportedLanguage[];

type MissingSupportedLanguage = Exclude<
  SupportedLanguage,
  (typeof SUPPORTED_LANGUAGES)[number]
>;

true satisfies MissingSupportedLanguage extends never ? true : never;

export const DESKTOP_LANGUAGE_CHANGED_EVENT = "desktop-language-changed";
const DESKTOP_LANGUAGE_STORAGE_KEY = "stella-desktop-language";

export const isSupportedLanguage = isUiLocale;

const detectLanguage = (): SupportedLanguage => {
  const languages =
    typeof navigator !== "undefined" && "languages" in navigator
      ? navigator.languages
      : [];

  for (const candidate of languages) {
    const language = resolveUiLocale(candidate);
    if (language) {
      return language;
    }
  }

  return "en";
};

export type DesktopMessages = typeof en;

// English is bundled with the app; every other catalogue is its own chunk,
// fetched when that language is chosen.
type CatalogueModule = { default: DesktopMessages };

const catalogueModules = {
  ar: async () => import("./langs/ar.json"),
  cs: async () => import("./langs/cs.json"),
  de: async () => import("./langs/de.json"),
  es: async () => import("./langs/es.json"),
  et: async () => import("./langs/et.json"),
  fr: async () => import("./langs/fr.json"),
  hu: async () => import("./langs/hu.json"),
  it: async () => import("./langs/it.json"),
  lt: async () => import("./langs/lt.json"),
  lv: async () => import("./langs/lv.json"),
  pl: async () => import("./langs/pl.json"),
  "pt-BR": async () => import("./langs/pt-BR.json"),
  sk: async () => import("./langs/sk.json"),
} as const satisfies Record<
  Exclude<SupportedLanguage, "en">,
  () => Promise<CatalogueModule>
>;

const detectedLanguage = detectLanguage();

const storedLanguage = (): SupportedLanguage | null => {
  try {
    const stored = localStorage.getItem(DESKTOP_LANGUAGE_STORAGE_KEY);
    return stored !== null && isSupportedLanguage(stored) ? stored : null;
  } catch {
    return null;
  }
};

export const getPreferredLanguage = (): SupportedLanguage =>
  storedLanguage() ?? detectedLanguage;

export const setPreferredLanguage = async (language: SupportedLanguage) => {
  // The tray, the menus and the notifications render from the locale the
  // backend holds, so the choice has to reach it, not only this window. It
  // is stored only once the backend accepted it: a refused choice left in
  // storage would come back on the next window as if it had gone through.
  await invoke("set_desktop_language", { language });
  localStorage.setItem(DESKTOP_LANGUAGE_STORAGE_KEY, language);
  await emit(DESKTOP_LANGUAGE_CHANGED_EVENT, { language });
};

const nativeLanguage = async (): Promise<SupportedLanguage> => {
  const native = await invoke<string>("get_desktop_language");
  return isSupportedLanguage(native) ? native : detectedLanguage;
};

/** The language a window draws its first frame in. It only reads: what the
 *  app settles on is `synchronizeDesktopLanguage`'s to store. */
export const readOpeningLanguage = async (): Promise<SupportedLanguage> =>
  storedLanguage() ?? (await nativeLanguage());

/**
 * Settles the one language the app runs in when a window starts.
 *
 * A stored choice wins: the backend may predate it, and adopting the
 * backend's own resolution would silently discard what the user picked.
 * With nothing stored, the backend's resolution is adopted instead of
 * detecting a second time here, so the tray and the windows cannot start
 * out in different languages.
 */
export const synchronizeDesktopLanguage =
  async (): Promise<SupportedLanguage> => {
    const stored = storedLanguage();
    if (stored) {
      await invoke("set_desktop_language", { language: stored });
      return stored;
    }

    const language = await nativeLanguage();
    localStorage.setItem(DESKTOP_LANGUAGE_STORAGE_KEY, language);
    return language;
  };

/** Lays the window out in the language's own direction, so an RTL locale
 *  mirrors the whole UI rather than only its text. */
export const applyDocumentLanguage = (language: SupportedLanguage): void => {
  document.documentElement.lang = language;
  document.documentElement.dir = getUiLocaleDirection(language);
};

const resolvedTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

export const loadMessages = async (
  language: SupportedLanguage,
): Promise<DesktopMessages> => {
  if (language === "en") {
    return en;
  }
  try {
    return (await catalogueModules[language]()).default;
  } catch {
    return en;
  }
};

export const defaultMessages = en;

/**
 * The window's language as `DesktopIntlProvider` set it. The provider only
 * takes a supported language, so any other locale is a wiring defect.
 */
export const useDesktopLanguage = (): SupportedLanguage => {
  const locale = useLocale();
  return isSupportedLanguage(locale)
    ? locale
    : panic(`The desktop window has no supported language: ${locale}`);
};

export const DesktopIntlProvider = ({
  children,
  language,
  messages,
}: {
  children: React.ReactNode;
  language: SupportedLanguage;
  messages: DesktopMessages;
}) => (
  <IntlProvider
    locale={language}
    messages={messages}
    timeZone={resolvedTimeZone}
  >
    <DialogProvider
      labels={{
        close: messages.dialog.close,
        unsavedChanges: messages.dialog.unsavedChangesEscape,
        unsavedChangesClose: messages.dialog.unsavedChangesClose,
      }}
    >
      {children}
    </DialogProvider>
  </IntlProvider>
);
