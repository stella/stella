import { beforeEach, expect, spyOn, test } from "bun:test";
import fc from "fast-check";
import { runInNewContext } from "node:vm";
import { createFormatter, createTranslator } from "use-intl";

import { assertProperty } from "@stll/property-testing";
import { stellaToast } from "@stll/ui/toast";

import {
  buildFormattingLocale,
  buildMessageLocale,
  folioMessageLoaders,
  getFormatter,
  getFormattingLocale,
  getMessageLocale,
  loadDomainMessages,
  loadLocaleMessages,
  supportedLanguages,
  useI18nStore,
} from "@/i18n/i18n-store";
import type { NumberingPreference, SupportedLanguage } from "@/i18n/i18n-store";
import en from "@/i18n/langs/en.json";
import {
  domainMessageLoaders,
  MESSAGE_DOMAINS,
} from "@/i18n/langs/loaders.gen";
import enTemplates from "@/i18n/namespaces/en/templates.json";
import { getAnalytics } from "@/lib/analytics/provider";

type PrepaintOptions = {
  attributes?: Readonly<Record<string, string>>;
  languages?: readonly string[];
  prefersDark?: boolean;
  storage?: Readonly<Record<string, string>>;
  storageThrows?: boolean;
};

const runPrepaint = async ({
  attributes = {},
  languages = [],
  prefersDark = false,
  storage = {},
  storageThrows = false,
}: PrepaintOptions = {}) => {
  const source = await Bun.file(
    new URL("../../public/prepaint-init.js", import.meta.url),
  ).text();
  const classNames = new Set<string>();
  const documentElement = {
    dataset: { theme: attributes["data-theme"] },
    lang: "en",
    dir: "ltr",
    getAttribute: (name: string) => attributes[name] ?? null,
    classList: {
      toggle: (token: string, force: boolean) =>
        force ? classNames.add(token) : classNames.delete(token),
      add: (...tokens: string[]) => {
        for (const token of tokens) {
          if (/\s/u.test(token)) {
            throw new DOMException(
              "The token contains HTML space characters",
              "InvalidCharacterError",
            );
          }
          classNames.add(token);
        }
      },
    },
    style: {
      colorScheme: "",
      backgroundColor: "",
    },
  };

  runInNewContext(source, {
    document: { documentElement },
    localStorage: {
      getItem: (key: string) => {
        if (storageThrows) {
          throw new DOMException("Storage is unavailable", "SecurityError");
        }
        return storage[key] ?? null;
      },
    },
    matchMedia: () => ({ matches: prefersDark }),
    navigator: { languages },
  });

  return { classNames, documentElement };
};

// Baseline: the app has already booted in English, so the boot latch is on.
const resetToBootedEnglish = (): void => {
  useI18nStore.setState({
    lang: "en",
    messages: en,
    loadedLang: "en",
    isLoaded: true,
    hasLoadedOnce: true,
    region: "US",
    regionalFormat: "auto",
    calendar: "auto",
    numberingSystem: "auto",
    weekStart: "auto",
  });
  void useI18nStore.getState().loadMessages("en");
};

beforeEach(() => {
  resetToBootedEnglish();
});

test("switching to an unbundled language keeps the boot latch on", async () => {
  const isLoadedSeen: boolean[] = [];
  const hasLoadedOnceSeen: boolean[] = [];
  const unsubscribe = useI18nStore.subscribe((state) => {
    isLoadedSeen.push(state.isLoaded);
    hasLoadedOnceSeen.push(state.hasLoadedOnce);
  });

  await useI18nStore.getState().loadMessages("cs");
  unsubscribe();

  // A non-English bundle is loaded async, so isLoaded must dip false while it
  // streams in. That dip is exactly what used to unmount the app (and any
  // in-progress onboarding) via the boot spinner.
  expect(isLoadedSeen).toContain(false);

  // The boot latch must stay on through the whole switch, so the provider
  // keeps the app mounted and swaps the locale in place.
  expect(hasLoadedOnceSeen.every(Boolean)).toBe(true);

  const state = useI18nStore.getState();
  expect(state.loadedLang).toBe("cs");
  expect(state.isLoaded).toBe(true);
  expect(state.messages).not.toBe(en);
});

test("cold boot into a persisted non-English language holds the spinner", async () => {
  // Post-hydration cold boot: the persisted language is non-English, only the
  // bundled English messages are loaded, and the latch has not fired yet.
  useI18nStore.setState({
    lang: "cs",
    messages: en,
    loadedLang: "en",
    isLoaded: false,
    hasLoadedOnce: false,
  });

  const load = useI18nStore.getState().loadMessages("cs");

  // While the Czech bundle streams in the latch must stay off, so the provider
  // keeps the boot spinner up instead of flashing the English bundle first.
  expect(useI18nStore.getState().hasLoadedOnce).toBe(false);

  await load;

  const state = useI18nStore.getState();
  expect(state.hasLoadedOnce).toBe(true);
  expect(state.loadedLang).toBe("cs");
});

test("cold boot in English latches the spinner off synchronously", async () => {
  // The English bundle ships with the app, so loadMessages resolves on the sync
  // fast path and must latch before the first render (no boot spinner flash).
  useI18nStore.setState({
    lang: "en",
    messages: en,
    loadedLang: "en",
    isLoaded: true,
    hasLoadedOnce: false,
  });

  const load = useI18nStore.getState().loadMessages("en");
  expect(useI18nStore.getState().hasLoadedOnce).toBe(true);
  await load;
});

test("prepaint resolves system theme without changing server locale", async () => {
  const result = await runPrepaint({
    attributes: { "data-theme": "system" },
    prefersDark: true,
    languages: ["ar"],
  });
  expect(result.classNames.has("dark")).toBe(true);
  expect(result.documentElement.lang).toBe("en");
  expect(result.documentElement.dir).toBe("ltr");
});

test("explicit light ignores the system dark preference", async () => {
  const result = await runPrepaint({
    attributes: { "data-theme": "light" },
    prefersDark: true,
  });
  expect(result.classNames.has("dark")).toBe(false);
});

test("buildFormattingLocale never builds an invalid tag for any language + region", () => {
  // "pt-BR" already encodes a region; appending another (e.g. "BR") would
  // build "pt-BR-BR", which Intl.Locale rejects.
  for (const lang of supportedLanguages) {
    const tag = buildFormattingLocale({
      lang,
      region: "BR",
      regionalFormat: "auto",
      calendar: "islamic-umalqura",
      numberingSystem: "arab",
      weekStart: "sunday",
    });
    expect(() => new Intl.Locale(tag)).not.toThrow();
  }
});

test("numbers inside a message use the same digits as the formatter", () => {
  // A plural's `#` is formatted by the message locale, `{n}` arguments by
  // the formatter; with Arabic UI the two printed different digits.
  const expectSameDigits = (
    lang: SupportedLanguage,
    numberingSystem: NumberingPreference,
  ) => {
    const options = {
      lang,
      region: "",
      regionalFormat: "auto",
      calendar: "auto",
      numberingSystem,
      weekStart: "auto",
    } as const;
    const translate = createTranslator({
      locale: buildMessageLocale(options),
      messages: { probe: "{count, plural, other {#}}" },
    });
    const formatter = createFormatter({
      locale: buildFormattingLocale(options),
      timeZone: "UTC",
    });
    expect(translate("probe", { count: 6 })).toBe(formatter.number(6));
    expect(new Intl.Locale(buildMessageLocale(options)).baseName).toBe(lang);
  };
  for (const lang of supportedLanguages) {
    expectSameDigits(lang, "auto");
    expectSameDigits(lang, "latn");
    expectSameDigits(lang, "arab");
  }
});

test("Indian regional format uses lakh and crore grouping", () => {
  useI18nStore.getState().setRegionalFormat("en-IN");

  expect(getFormattingLocale()).toBe("en-IN");
  expect(
    getFormatter().number(12_345_678.9, {
      style: "currency",
      currency: "INR",
      minimumFractionDigits: 2,
    }),
  ).toBe("₹1,23,45,678.90");
});

test("regional format stays independent from the display language", async () => {
  useI18nStore.getState().setRegionalFormat("en-IN");
  await useI18nStore.getState().loadMessages("de");

  expect(useI18nStore.getState().lang).toBe("de");
  expect(getMessageLocale()).toBe("de");
  expect(getFormattingLocale()).toBe("en-IN");
});

test("automatic regional format restores the detected language-region pair", () => {
  useI18nStore.getState().setRegionalFormat("en-IN");
  useI18nStore.getState().setRegionalFormat("auto");

  expect(getFormattingLocale()).toBe("en-US");
  expect(
    getFormatter().number(12_345_678.9, {
      style: "currency",
      currency: "INR",
      minimumFractionDigits: 2,
    }),
  ).toBe("₹12,345,678.90");
});

test("loadedLang and messages advance together", async () => {
  await useI18nStore.getState().loadMessages("cs");
  const afterCs = useI18nStore.getState();
  expect(afterCs.loadedLang).toBe("cs");
  const csMessages = afterCs.messages;

  await useI18nStore.getState().loadMessages("en");
  const afterEn = useI18nStore.getState();
  expect(afterEn.loadedLang).toBe("en");
  expect(afterEn.messages).not.toBe(csMessages);
  expect(afterEn.hasLoadedOnce).toBe(true);
});

// The failure cases switch to a locale no other test here loads, so its
// domains are not already cached from a successful load.
const UNLOADED_LOCALE = "lv";

const expectFailedSwitchIsReported = async (
  bundleError: Error,
): Promise<void> => {
  const toastSpy = spyOn(stellaToast, "add").mockReturnValue("toast-1");
  const captureSpy = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );

  try {
    await useI18nStore.getState().loadMessages(UNLOADED_LOCALE);

    const state = useI18nStore.getState();
    expect(state.lang).toBe("en");
    expect(state.loadedLang).toBe("en");
    expect(state.isLoaded).toBe(true);
    expect(captureSpy).toHaveBeenCalledWith(bundleError, {
      fingerprintKey: "loadMessages:failure",
      scope: { type: "handler", handlerId: "loadMessages:failure" },
    });
    expect(toastSpy).toHaveBeenCalledWith({
      type: "error",
      title: en.common.languageLoadFailed,
    });
  } finally {
    toastSpy.mockRestore();
    captureSpy.mockRestore();
  }
};

test("a failed first load leaves the store on the unloaded shell", async () => {
  // Before any locale has loaded, the store holds the shell catalog.
  useI18nStore.setState({
    lang: "en",
    messages: en,
    loadedLang: "en",
    isLoaded: false,
    hasLoadedOnce: false,
  });
  const bundleError = new TypeError(
    "Failed to fetch dynamically imported module",
  );
  const loaderSpy = spyOn(domainMessageLoaders.hu, "auth").mockRejectedValue(
    bundleError,
  );
  const toastSpy = spyOn(stellaToast, "add").mockReturnValue("toast-1");
  const captureSpy = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  try {
    await useI18nStore.getState().loadMessages("hu");

    const state = useI18nStore.getState();
    expect(state.loadedLang).toBe("en");
    expect(state.isLoaded).toBe(false);
    expect(state.hasLoadedOnce).toBe(false);
    expect(captureSpy).toHaveBeenCalledWith(bundleError, {
      fingerprintKey: "loadMessages:failure",
      scope: { type: "handler", handlerId: "loadMessages:failure" },
    });
  } finally {
    loaderSpy.mockRestore();
    toastSpy.mockRestore();
    captureSpy.mockRestore();
  }
});

test("reports a language bundle that fails to load and keeps the previous language", async () => {
  const bundleError = new TypeError(
    "Failed to fetch dynamically imported module",
  );
  const loaderSpy = spyOn(
    domainMessageLoaders[UNLOADED_LOCALE],
    "billing",
  ).mockRejectedValue(bundleError);
  try {
    await expectFailedSwitchIsReported(bundleError);
    // The failed domain is forgotten: the next switch loads it again.
    loaderSpy.mockRestore();
    await useI18nStore.getState().loadMessages(UNLOADED_LOCALE);
    expect(useI18nStore.getState().loadedLang).toBe(UNLOADED_LOCALE);
  } finally {
    loaderSpy.mockRestore();
  }
});

test("reports a folio catalog that fails to load and keeps the previous language", async () => {
  const bundleError = new TypeError(
    "Failed to fetch dynamically imported module",
  );
  const loaderSpy = spyOn(
    folioMessageLoaders,
    UNLOADED_LOCALE,
  ).mockRejectedValue(bundleError);
  try {
    await expectFailedSwitchIsReported(bundleError);
  } finally {
    loaderSpy.mockRestore();
  }
});

test("folio defaults preserve frozen app catalogs and app-owned messages", async () => {
  const appMessages = {
    ...en,
    folio: {
      ...en.folio,
      editor: Object.freeze({
        outlineDepthAll: "App outline depths",
        outlineDepthLabel: en.folio.editor.outlineDepthLabel,
        outlineDepthThree: en.folio.editor.outlineDepthThree,
        outlineDepthTwo: en.folio.editor.outlineDepthTwo,
      }),
    },
  };
  const before = structuredClone(appMessages);
  const folioCatalog = await folioMessageLoaders.lt();
  const editorDefaults = folioCatalog.folio["editor"];
  if (editorDefaults === undefined || typeof editorDefaults === "string") {
    throw new TypeError("The editor catalog must contain message defaults");
  }
  const accessibleName = editorDefaults["accessibleName"];
  if (typeof accessibleName !== "string") {
    throw new TypeError("The editor catalog must contain its accessible name");
  }
  const catalogBefore = structuredClone(folioCatalog);
  const loader = spyOn(domainMessageLoaders.lt, "templates").mockResolvedValue({
    ...enTemplates,
    folio: appMessages.folio,
  });
  try {
    const merged = await loadLocaleMessages("lt");
    expect(merged.folio.editor).not.toBe(appMessages.folio.editor);
    expect(merged.folio.editor.outlineDepthAll).toBe("App outline depths");
    expect(merged.folio.editor).toMatchObject({
      accessibleName,
    });
    expect(appMessages).toEqual(before);
    expect(folioCatalog).toEqual(catalogBefore);
  } finally {
    loader.mockRestore();
  }
});

test("concurrent and repeated loads of a domain resolve to one catalog", async () => {
  const [first, second] = await Promise.all([
    loadDomainMessages("pl", "chat"),
    loadDomainMessages("pl", "chat"),
  ]);
  expect(second).toBe(first);
  expect(await loadDomainMessages("pl", "chat")).toBe(first);
  expect(first).toEqual(await domainMessageLoaders.pl.chat());
});

test("loading domains is idempotent in any order and overlap", async () => {
  const firstResults = new Map<string, object>();
  await assertProperty(
    "loading domains is idempotent in any order and overlap",
    fc.asyncProperty(
      fc.array(fc.array(fc.constantFrom(...MESSAGE_DOMAINS))),
      async (waves) => {
        for (const wave of waves) {
          const loaded = await Promise.all(
            wave.map(async (domain) => ({
              domain,
              messages: await loadDomainMessages("et", domain),
            })),
          );
          for (const { domain, messages } of loaded) {
            const current: object = messages;
            const first = firstResults.get(domain) ?? current;
            firstResults.set(domain, first);
            expect(current).toBe(first);
          }
        }
      },
    ),
  );
});

test("a locale's catalog holds every domain and the folio editor strings", async () => {
  const messages = await loadLocaleMessages("de");
  for (const domain of MESSAGE_DOMAINS) {
    const catalog: object = await loadDomainMessages("de", domain);
    for (const key of Object.keys(catalog)) {
      expect(Object.hasOwn(messages, key)).toBe(true);
    }
  }
  const folio = await folioMessageLoaders.de();
  expect(Object.keys(messages.folio)).toEqual(
    expect.arrayContaining(Object.keys(folio.folio)),
  );
});
