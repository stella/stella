import { createContext, createElement, use } from "react";
import type { PropsWithChildren } from "react";

import { createIsomorphicFn } from "@tanstack/react-start";
import { panic, Result } from "better-result";
import { createFormatter } from "use-intl/core";
import { create, useStore } from "zustand";

import type folioEn from "@stll/folio-react/messages/en";
import type { FolioLocale } from "@stll/folio-react/messages/locales";
import { getUiLocaleDirection, UI_LOCALES } from "@stll/locales";
import type { UiLocale } from "@stll/locales";

import { intlErrorHandlers } from "@/i18n/intl-errors";
import {
  assembleCatalog,
  domainMessageLoaders,
} from "@/i18n/langs/loaders.gen";
import type { DomainCatalogs, MessageDomain } from "@/i18n/langs/loaders.gen";
import {
  getRequestI18nStore,
  initializeRequestI18n,
} from "@/i18n/request-i18n.server";
import { shellMessages } from "@/i18n/shell-messages";
import type { CoreMessages, LocaleMessages } from "@/i18n/shell-messages";
import { resolveAppTimeZone, SERVER_I18N_TIME_ZONE } from "@/i18n/time-zone";
import {
  createTranslators,
  getCoreTranslator as getBrowserCoreTranslator,
  getTranslator as getBrowserTranslator,
  setTranslators,
} from "@/i18n/translator";
import type { Translators } from "@/i18n/translator";
import { defaultPresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import type { PresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import { persistPresentationPrefs } from "@/lib/account/presentation-prefs/provider";
import { getAnalytics } from "@/lib/analytics/provider";
import { notifyUserError } from "@/lib/errors/user-toast";

// UI presentation order for language pickers: English first, then the other
// shared `UiLocale` tags by code. Message lookup itself is keyed, so order is
// cosmetic.
export const supportedLanguages = [
  "en",
  ...UI_LOCALES.filter((locale) => locale !== "en").toSorted(),
] as const;

export type SupportedLanguage = UiLocale;
export type { CoreMessages, LocaleMessages };

type DomainLoaders = {
  [Domain in MessageDomain]: () => Promise<DomainCatalogs[Domain]>;
};

// The generated table is the only place a locale's domain files are
// imported. Typing it here checks every locale's files against the English
// shape (a missing key fails typecheck), and the companion check below
// rejects a locale directory the app does not support.
const localeDomainLoaders: Record<SupportedLanguage, DomainLoaders> =
  domainMessageLoaders;

true satisfies Exclude<
  keyof typeof domainMessageLoaders,
  SupportedLanguage
> extends never
  ? true
  : never;

/**
 * One locale's domain catalog. The loaders are dynamic imports, so the
 * module map already shares one fetch between concurrent and repeated calls
 * and every call resolves to the same catalog object.
 */
export const loadDomainMessages = async <Domain extends MessageDomain>(
  lang: SupportedLanguage,
  domain: Domain,
): Promise<DomainCatalogs[Domain]> => await localeDomainLoaders[lang][domain]();

// Every app language needs a folio editor catalog; a language folio does not
// ship fails typecheck here instead of rendering English editor strings.
type MissingFolioLocale = Exclude<SupportedLanguage, FolioLocale>;

true satisfies MissingFolioLocale extends never ? true : never;

type FolioCatalog = typeof folioEn;
type FolioCatalogLoader = () => FolioCatalog | Promise<FolioCatalog>;

// One module per locale keeps every catalog out of the eager graph; the
// all-locales entry is banned in apps/web by oxlint.config.ts.
export const folioMessageLoaders = {
  en: async () => (await import("@stll/folio-react/messages/en")).default,
  ar: async () => (await import("@stll/folio-react/messages/ar")).default,
  cs: async () => (await import("@stll/folio-react/messages/cs")).default,
  de: async () => (await import("@stll/folio-react/messages/de")).default,
  es: async () => (await import("@stll/folio-react/messages/es")).default,
  et: async () => (await import("@stll/folio-react/messages/et")).default,
  fr: async () => (await import("@stll/folio-react/messages/fr")).default,
  hu: async () => (await import("@stll/folio-react/messages/hu")).default,
  it: async () => (await import("@stll/folio-react/messages/it")).default,
  lt: async () => (await import("@stll/folio-react/messages/lt")).default,
  lv: async () => (await import("@stll/folio-react/messages/lv")).default,
  pl: async () => (await import("@stll/folio-react/messages/pl")).default,
  "pt-BR": async () =>
    (await import("@stll/folio-react/messages/pt-BR")).default,
  sk: async () => (await import("@stll/folio-react/messages/sk")).default,
} as const satisfies Record<SupportedLanguage, FolioCatalogLoader>;

export const LANG_ENDONYMS = {
  en: "English",
  ar: "العربية",
  cs: "Čeština",
  de: "Deutsch",
  es: "Español",
  et: "Eesti",
  fr: "Français",
  hu: "Magyar",
  it: "Italiano",
  lt: "Lietuvių",
  lv: "Latviešu",
  pl: "Polski",
  "pt-BR": "Português (Brasil)",
  sk: "Slovenčina",
} as const satisfies Record<SupportedLanguage, string>;

export const getLangDir = getUiLocaleDirection;

type MessageTree = { [key: string]: string | MessageTree };

const applyMessageDefaults = (
  target: MessageTree,
  defaults: MessageTree,
): void => {
  for (const [key, defaultValue] of Object.entries(defaults)) {
    // Guard the prototype chain: a literal `__proto__`/`constructor`/`prototype`
    // key in a catalog would otherwise pollute Object.prototype via assignment.
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      continue;
    }
    const current = target[key];
    if (current === undefined) {
      Object.defineProperty(target, key, {
        value: defaultValue,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      continue;
    }
    if (
      typeof current !== "string" &&
      !Array.isArray(current) &&
      typeof defaultValue !== "string" &&
      !Array.isArray(defaultValue)
    ) {
      applyMessageDefaults(current, defaultValue);
    }
  }
};

/**
 * A list of headings has one name in the app: the editor's takes the name it
 * has beside a statute or a decision.
 */
const sharedFolioNames = ({ statutes }: LocaleMessages) =>
  ({
    editor: {
      outlineTitle: statutes.outline,
      showDocumentOutline: statutes.outline,
    },
  }) satisfies { editor: Partial<FolioCatalog["folio"]["editor"]> };

/**
 * The folio editor ships its own UI catalog (`@stll/folio-react/messages/*`)
 * and reads the `folio.*` namespace from the app's IntlProvider. Merge the
 * package catalog under the app's own `folio.*` keys (the app wins on shared
 * keys, per the package's documented contract) so new editor strings resolve
 * at runtime without copying keys into the app language files.
 */
const withFolioMessages = (
  messages: LocaleMessages,
  folioCatalog: FolioCatalog,
): LocaleMessages => {
  const folio = structuredClone(messages.folio);
  applyMessageDefaults(folio, sharedFolioNames(messages));
  applyMessageDefaults(folio, folioCatalog.folio);
  return { ...messages, folio };
};

const defaultLanguage = "en";
const defaultRegion = defaultPresentationPrefs.region;

/**
 * Every domain of one locale, with the folio editor catalog merged in. All
 * of them load in parallel and are merged before the store applies them, so
 * a language switch never renders a partial catalog or English editor
 * strings in between.
 */
export const loadLocaleMessages = async (
  lang: SupportedLanguage,
): Promise<LocaleMessages> => {
  const loadDomain = async <Domain extends MessageDomain>(domain: Domain) =>
    await loadDomainMessages(lang, domain);
  const [messages, folioCatalog] = await Promise.all([
    assembleCatalog(loadDomain),
    folioMessageLoaders[lang](),
  ]);
  return withFolioMessages(messages, folioCatalog);
};

const shellTranslators = createTranslators(
  { status: "shell" },
  intlErrorHandlers(defaultLanguage),
);
setTranslators(shellTranslators);

const requestTranslators = (): Translators => {
  const state = currentI18nStore().getState();
  const cached = requestTranslatorCache.get(state);
  if (cached) {
    return cached;
  }
  const ready = selectReadyCatalog(state);
  const translators = createTranslators(
    ready === null
      ? { status: "shell" }
      : { status: "ready", locale: ready.lang, messages: ready.messages },
    intlErrorHandlers(selectLoadedLang(state)),
  );
  requestTranslatorCache.set(state, translators);
  return translators;
};

/** Translates `core` keys: valid before the root has loaded a locale. */
export const getCoreTranslator = createIsomorphicFn()
  .server(() => requestTranslators().core)
  .client(() => getBrowserCoreTranslator());

/**
 * Translates any key of the whole catalog: valid once the root has loaded a
 * locale (see `@/i18n/translator`).
 */
export const getTranslator = createIsomorphicFn()
  .server(() => requestTranslators().full)
  .client(() => getBrowserTranslator());

type CalendarPreference = PresentationPrefs["calendar"];
export type NumberingPreference = PresentationPrefs["numberingSystem"];
export type RegionalFormatPreference = PresentationPrefs["regionalFormat"];
type WeekStartPreference = PresentationPrefs["weekStart"];

export const REGIONAL_FORMATS = ["en-IN"] as const satisfies readonly Exclude<
  RegionalFormatPreference,
  "auto"
>[];

export const REGIONAL_FORMAT_LABELS = {
  "en-IN": "English (India)",
} as const satisfies Record<Exclude<RegionalFormatPreference, "auto">, string>;

const WEEK_START_KEYWORD = {
  saturday: "sat",
  sunday: "sun",
  monday: "mon",
} as const satisfies Record<Exclude<WeekStartPreference, "auto">, string>;

/**
 * The digits the reader sees: "auto" means Eastern Arabic-Indic for Arabic
 * and Western digits elsewhere. One owner for both locales below, so a number
 * formatted by the formatter and one an ICU message formats (a plural's `#`)
 * never differ in digits.
 */
const resolveNumberingSystem = (
  language: string,
  numberingSystem: NumberingPreference,
) => {
  const autoNumbers = language === "ar" ? "arab" : "latn";
  const numbers = numberingSystem === "auto" ? autoNumbers : numberingSystem;
  return { autoNumbers, numbers };
};

type MessageLocaleOptions = Pick<
  FormattingLocaleOptions,
  "lang" | "region" | "regionalFormat" | "numberingSystem"
>;

/**
 * BCP-47 locale messages render in: the UI language, carrying the formatting
 * locale's number system as a -u-nu- keyword so the numbers ICU formats
 * inside a message (a plural's `#`, `{n, number}`) use the same digits as
 * `format.number`. Plural rules and the language itself stay the UI
 * language's; read the language with `useMessageLocale`, which drops the
 * keyword.
 */
export const buildMessageLocale = ({
  lang,
  region,
  regionalFormat,
  numberingSystem,
}: MessageLocaleOptions): string => {
  const autoBase = region && !lang.includes("-") ? `${lang}-${region}` : lang;
  const base = regionalFormat === "auto" ? autoBase : regionalFormat;
  const { numbers } = resolveNumberingSystem(
    new Intl.Locale(base).language,
    numberingSystem,
  );
  // Western digits need no keyword, except in a language whose own default
  // Intl may resolve differently (Arabic).
  const languageDefault = resolveNumberingSystem(
    new Intl.Locale(lang).language,
    "auto",
  ).numbers;
  return numbers === "latn" && languageDefault === "latn"
    ? lang
    : `${lang}-u-nu-${numbers}`;
};

type FormattingLocaleOptions = {
  lang: SupportedLanguage;
  region: string;
  regionalFormat: RegionalFormatPreference;
  calendar: CalendarPreference;
  numberingSystem: NumberingPreference;
  weekStart: WeekStartPreference;
};

/**
 * BCP-47 locale used for formatting. The base carries the detected region
 * (e.g. ar-SA) so date/number formatting and the first day of the week follow
 * the country; Unicode (-u-) extensions carry the calendar, an explicit
 * first-day-of-week override (fw), and the number system. "auto" resolves to
 * Gregorian (the safe default for legal dates, even in Arabic) and to Eastern
 * Arabic-Indic digits for Arabic / Western digits elsewhere. A region-less,
 * all-default non-Arabic locale keeps its plain tag, so most callers are
 * unaffected.
 */
export const buildFormattingLocale = ({
  lang,
  region,
  regionalFormat,
  calendar,
  numberingSystem,
  weekStart,
}: FormattingLocaleOptions): string => {
  // A regional-format override is a complete locale because Intl grouping is
  // language-sensitive: en-IN uses lakhs/crores while de-IN does not. In auto
  // mode, skip the detected region when the UI language already encodes one
  // (e.g. pt-BR), which avoids an invalid tag like "pt-BR-BR".
  const autoBase = region && !lang.includes("-") ? `${lang}-${region}` : lang;
  const base = regionalFormat === "auto" ? autoBase : regionalFormat;
  const formattingLanguage = new Intl.Locale(base).language;
  const calendarSystem = calendar === "auto" ? "gregory" : calendar;
  const { autoNumbers, numbers } = resolveNumberingSystem(
    formattingLanguage,
    numberingSystem,
  );

  // Unicode extension keywords, kept in canonical (alphabetical) order: ca, fw, nu.
  const keywords: string[] = [];
  // Pin Arabic to an explicit calendar (some CLDR regions default to a
  // non-Gregorian one) and carry any non-Gregorian opt-in.
  if (calendarSystem !== "gregory" || formattingLanguage === "ar") {
    keywords.push(`ca-${calendarSystem}`);
  }
  if (weekStart !== "auto") {
    keywords.push(`fw-${WEEK_START_KEYWORD[weekStart]}`);
  }
  if (numbers !== "latn" || autoNumbers !== "latn") {
    keywords.push(`nu-${numbers}`);
  }
  return keywords.length > 0 ? `${base}-u-${keywords.join("-")}` : base;
};

// Locale-aware formatter for non-React code (utilities, store logic), mirroring
// getTranslator. React components use useFormatter from
// @/i18n/formatting-context, which reads the same locale from the provider.
// Both are kept in sync by the store.
let formatter = createFormatter({
  locale: "en",
  timeZone: SERVER_I18N_TIME_ZONE,
});
let formatterLocale = "en";
let formatterTimeZone = SERVER_I18N_TIME_ZONE;

export const getFormatter = createIsomorphicFn()
  .server(() =>
    createFormatter({
      locale: getFormattingLocale(),
      timeZone: SERVER_I18N_TIME_ZONE,
    }),
  )
  .client(() => formatter);

type ReadyCatalog = {
  status: "ready";
  lang: SupportedLanguage;
  messages: LocaleMessages;
};

/**
 * The message catalog the store holds. `messages` exists only where one
 * locale's whole catalog has loaded; before that the app has the shell, the
 * English `core` domain in the startup bundle.
 */
type CatalogState =
  // Before the first locale loads, and after that load fails (the next load
  // retries).
  | { status: "shell" }
  // The first locale is loading; the shell renders meanwhile.
  | { status: "first-load"; lang: SupportedLanguage }
  | ReadyCatalog
  // A switch to `lang` is loading. The previous catalog keeps rendering, so
  // the app stays mounted and swaps the locale in place.
  | { status: "switching"; lang: SupportedLanguage; from: ReadyCatalog };

type State = {
  catalog: CatalogState;
  // Server-readable region subtag for regional formatting and the first day of week.
  region: string;
  regionalFormat: RegionalFormatPreference;
  calendar: CalendarPreference;
  numberingSystem: NumberingPreference;
  weekStart: WeekStartPreference;
};

type Actions = {
  loadMessages: (
    lang: SupportedLanguage,
    isCurrent?: () => boolean,
  ) => Promise<void>;
  setCalendar: (calendar: CalendarPreference) => void;
  setNumberingSystem: (numberingSystem: NumberingPreference) => void;
  setRegionalFormat: (regionalFormat: RegionalFormatPreference) => void;
  setWeekStart: (weekStart: WeekStartPreference) => void;
};

/** The whole catalog that renders, or null while only the shell is loaded. */
export const selectReadyCatalog = ({
  catalog,
}: Pick<State, "catalog">): ReadyCatalog | null => {
  switch (catalog.status) {
    case "shell":
    case "first-load":
      return null;
    case "ready":
      return catalog;
    case "switching":
      return catalog.from;
    default:
      catalog satisfies never;
      return panic(`Unhandled catalog status: ${String(catalog)}`);
  }
};

/** The language messages render in; the shell is English. */
export const selectLoadedLang = (
  state: Pick<State, "catalog">,
): SupportedLanguage => {
  const ready = selectReadyCatalog(state);
  return ready === null ? defaultLanguage : ready.lang;
};

/** The language the reader chose: the one loading, else the one rendered. */
export const selectLang = ({
  catalog,
}: Pick<State, "catalog">): SupportedLanguage => {
  switch (catalog.status) {
    case "shell":
      return defaultLanguage;
    case "first-load":
    case "ready":
    case "switching":
      return catalog.lang;
    default:
      catalog satisfies never;
      return panic(`Unhandled catalog status: ${String(catalog)}`);
  }
};

/**
 * The messages React renders: the whole catalog once a locale is ready,
 * before that the shell's `core` domain.
 */
export const selectRenderedMessages = (
  state: Pick<State, "catalog">,
): LocaleMessages | CoreMessages => {
  const ready = selectReadyCatalog(state);
  return ready === null ? shellMessages : ready.messages;
};

/** The catalog while `lang` loads: what rendered before keeps rendering. */
const loadingCatalog = (
  catalog: CatalogState,
  lang: SupportedLanguage,
): CatalogState => {
  switch (catalog.status) {
    case "shell":
    case "first-load":
      return { status: "first-load", lang };
    case "ready":
      return { status: "switching", lang, from: catalog };
    case "switching":
      return { status: "switching", lang, from: catalog.from };
    default:
      catalog satisfies never;
      return panic(`Unhandled catalog status: ${String(catalog)}`);
  }
};

/** The catalog after a load failed or was abandoned: what rendered before it. */
const catalogBeforeLoad = (catalog: CatalogState): CatalogState => {
  switch (catalog.status) {
    case "first-load":
      return { status: "shell" };
    case "switching":
      return catalog.from;
    // Written directly meanwhile (`useI18nStore.setState`).
    case "shell":
    case "ready":
      return catalog;
    default:
      catalog satisfies never;
      return panic(`Unhandled catalog status: ${String(catalog)}`);
  }
};

// The load that owns the catalog state; a newer load or a restored catalog
// supersedes every load before it.
let loadRequestId = 0;

const refreshFormatter = (
  formattingLocale: string,
  timeZone = resolveAppTimeZone(),
): void => {
  formatterLocale = formattingLocale;
  formatterTimeZone = timeZone;
  formatter = createFormatter({
    locale: formattingLocale,
    timeZone,
  });
};

export const synchronizeFormatterTimeZone = (timeZone: string): void => {
  if (formatterTimeZone === timeZone) {
    return;
  }
  refreshFormatter(formatterLocale, timeZone);
};

/** Rebuild the non-React translators and formatter from a store state. */
const applyLocaleState = (state: State): void => {
  const ready = selectReadyCatalog(state);
  const lang = selectLoadedLang(state);
  setTranslators(
    createTranslators(
      ready === null
        ? { status: "shell" }
        : {
            status: "ready",
            // The translator's digits follow the number system too.
            locale: buildMessageLocale({
              lang,
              region: state.region,
              regionalFormat: state.regionalFormat,
              numberingSystem: state.numberingSystem,
            }),
            messages: ready.messages,
          },
      intlErrorHandlers(lang),
    ),
  );
  refreshFormatter(
    buildFormattingLocale({
      lang,
      region: state.region,
      regionalFormat: state.regionalFormat,
      calendar: state.calendar,
      numberingSystem: state.numberingSystem,
      weekStart: state.weekStart,
    }),
  );
};

export type I18nState = State & Actions;

const browserI18nStore = create<I18nState>()((set, get) => ({
  // Router hydration supplies the request catalogue before the first render.
  // The default store holds the shell until that snapshot exists.
  catalog: { status: "shell" },
  region: defaultRegion,
  regionalFormat: "auto",
  calendar: "auto",
  numberingSystem: "auto",
  weekStart: "auto",

  loadMessages: async (lang, isCurrent = () => true) => {
    if (!isCurrent()) {
      return;
    }
    const { catalog } = get();
    const rendered = selectReadyCatalog({ catalog });
    if (rendered?.lang === lang) {
      // The catalog already renders (e.g. restored on boot, or a switch back
      // before the previous switch landed, which this one supersedes).
      // Rehydrated formatting prefs still need to reach the shared
      // formatter, which was initialized as plain English/UTC.
      if (catalog.status === "switching") {
        loadRequestId += 1;
        set({ catalog: rendered });
      }
      applyLocaleState(get());
      return;
    }

    loadRequestId += 1;
    const requestId = loadRequestId;
    set({ catalog: loadingCatalog(catalog, lang) });

    const loaded = await Result.tryPromise({
      try: async () => await loadLocaleMessages(lang),
      catch: (cause) => cause,
    });
    if (requestId !== loadRequestId) {
      // A newer load or a restored catalog owns the state.
      return;
    }
    if (!isCurrent()) {
      // The caller abandoned this load: what rendered before it stays.
      const restored = catalogBeforeLoad(get().catalog);
      applyLocaleState({ ...get(), catalog: restored });
      set({ catalog: restored });
      return;
    }

    if (loaded.isErr()) {
      const restored = catalogBeforeLoad(get().catalog);
      applyLocaleState({ ...get(), catalog: restored });
      set({ catalog: restored });
      // The UI stays in the previous language; tell the user the switch
      // did not happen. The toast renders in that previous language.
      getAnalytics().captureError(loaded.error, {
        fingerprintKey: "loadMessages:failure",
        scope: { type: "handler", handlerId: "loadMessages:failure" },
      });
      notifyUserError(
        loaded.error,
        getCoreTranslator()("common.languageLoadFailed"),
      );
      return;
    }

    const ready: ReadyCatalog = {
      status: "ready",
      lang,
      messages: loaded.value,
    };
    applyLocaleState({ ...get(), catalog: ready });
    set({ catalog: ready });
  },

  setCalendar: (calendar) => {
    set({ calendar });
    persistPresentationPrefs(() => ({ calendar }));
    applyLocaleState(get());
  },

  setNumberingSystem: (numberingSystem) => {
    set({ numberingSystem });
    persistPresentationPrefs(() => ({ numberingSystem }));
    applyLocaleState(get());
  },

  setRegionalFormat: (regionalFormat) => {
    set({ regionalFormat });
    persistPresentationPrefs(() => ({ regionalFormat }));
    applyLocaleState(get());
  },

  setWeekStart: (weekStart) => {
    set({ weekStart });
    persistPresentationPrefs(() => ({ weekStart }));
    applyLocaleState(get());
  },
}));

const requestTranslatorCache = new WeakMap([
  [browserI18nStore.getInitialState(), shellTranslators],
]);

let clientInitialState = browserI18nStore.getInitialState();
const browserHydrationStore = {
  getState: browserI18nStore.getState,
  setState: browserI18nStore.setState,
  subscribe: browserI18nStore.subscribe,
  getInitialState: () => clientInitialState,
};

const currentI18nStore = createIsomorphicFn()
  .server(() => getRequestI18nStore() ?? browserI18nStore)
  .client(() => browserHydrationStore);

const RenderedI18nStoreContext = createContext<
  ReturnType<typeof currentI18nStore> | undefined
>(undefined);

/** Bind the initialized request store to streamed React descendants. */
export const RenderedI18nStoreProvider = ({ children }: PropsWithChildren) =>
  createElement(
    RenderedI18nStoreContext,
    { value: currentI18nStore() },
    children,
  );

export const useI18nStore = Object.assign(
  <T>(selector: (state: I18nState) => T): T => {
    const renderedStore = use(RenderedI18nStoreContext);
    return useStore(renderedStore ?? currentI18nStore(), selector);
  },
  {
    getState: () => currentI18nStore().getState(),
    setState: browserI18nStore.setState,
    subscribe: browserI18nStore.subscribe,
  },
);

type FormattingPreferences = Pick<
  PresentationPrefs,
  "calendar" | "numberingSystem" | "region" | "regionalFormat" | "weekStart"
>;

/** Apply committed presentation preferences without persisting them again. */
export const synchronizeFormattingPreferences = (
  preferences: FormattingPreferences,
): void => {
  const state = browserI18nStore.getState();
  if (
    state.calendar === preferences.calendar &&
    state.numberingSystem === preferences.numberingSystem &&
    state.region === preferences.region &&
    state.regionalFormat === preferences.regionalFormat &&
    state.weekStart === preferences.weekStart
  ) {
    return;
  }
  browserI18nStore.setState(preferences);
  applyLocaleState(browserI18nStore.getState());
};

type RenderedLocaleOptions = {
  locale: SupportedLanguage;
  messages: LocaleMessages;
  prefs: PresentationPrefs;
};
const renderedLocaleState = ({
  locale,
  messages,
  prefs,
}: RenderedLocaleOptions): I18nState => ({
  ...browserI18nStore.getInitialState(),
  catalog: { status: "ready", lang: locale, messages },
  region: prefs.region,
  regionalFormat: prefs.regionalFormat,
  calendar: prefs.calendar,
  numberingSystem: prefs.numberingSystem,
  weekStart: prefs.weekStart,
});
export const initializeRenderedLocale = createIsomorphicFn()
  .server((options: RenderedLocaleOptions) =>
    initializeRequestI18n(renderedLocaleState(options)),
  )
  .client((options: RenderedLocaleOptions) => {
    loadRequestId += 1;
    clientInitialState = renderedLocaleState(options);
    browserI18nStore.setState(clientInitialState);
    applyLocaleState(clientInitialState);
  });

/**
 * Apply an account locale after hydration without replacing the SSR snapshot.
 * It supersedes any load in flight, which can no longer replace it.
 */
export const applyClientDocumentLocale = (
  options: RenderedLocaleOptions,
): void => {
  loadRequestId += 1;
  const state = renderedLocaleState(options);
  browserI18nStore.setState(state);
  applyLocaleState(state);
};

/**
 * The current formatting locale for non-React code (region plus calendar,
 * number-system, and first-day-of-week extensions). React reads the same value
 * through useFormattingLocale from @/i18n/formatting-context.
 */
export const getFormattingLocale = (): string => {
  const state = useI18nStore.getState();
  return buildFormattingLocale({
    lang: selectLoadedLang(state),
    region: state.region,
    regionalFormat: state.regionalFormat,
    calendar: state.calendar,
    numberingSystem: state.numberingSystem,
    weekStart: state.weekStart,
  });
};

/** The message language, without regional formatting overrides. */
export const getMessageLocale = (): SupportedLanguage =>
  selectLoadedLang(useI18nStore.getState());
