import { beforeEach, expect, spyOn, test } from "bun:test";
import fc from "fast-check";
import { runInNewContext } from "node:vm";
import { createFormatter, createTranslator } from "use-intl";

import { assertProperty } from "@stll/property-testing";
import { stellaToast } from "@stll/ui/toast";

import {
  applyClientDocumentLocale,
  buildFormattingLocale,
  buildMessageLocale,
  folioMessageLoaders,
  getCoreTranslator,
  getFormatter,
  getFormattingLocale,
  getMessageLocale,
  getTranslator,
  loadDomainMessages,
  loadLocaleMessages,
  selectLang,
  selectLoadedLang,
  selectReadyCatalog,
  supportedLanguages,
  useI18nStore,
} from "@/i18n/i18n-store";
import type { NumberingPreference, SupportedLanguage } from "@/i18n/i18n-store";
import cs from "@/i18n/langs/cs.json";
import en from "@/i18n/langs/en.json";
import {
  domainMessageLoaders,
  MESSAGE_DOMAINS,
} from "@/i18n/langs/loaders.gen";
import enTemplates from "@/i18n/namespaces/en/templates.json";
import { defaultPresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import { getAnalytics } from "@/lib/analytics/provider";
import { startFromShell } from "@/testing/i18n-catalog";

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

// Baseline: the app has already booted in English.
const resetToBootedEnglish = (): void => {
  useI18nStore.setState({
    catalog: { status: "ready", lang: "en", messages: en },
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

const catalogStatusesDuring = async (
  load: () => Promise<void>,
): Promise<string[]> => {
  const statuses: string[] = [];
  const unsubscribe = useI18nStore.subscribe((state) => {
    statuses.push(state.catalog.status);
  });
  try {
    await load();
  } finally {
    unsubscribe();
  }
  return statuses;
};

const spyOnLoadFailureReports = () => {
  const toastSpy = spyOn(stellaToast, "add").mockReturnValue("toast-1");
  const captureSpy = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  return {
    toastSpy,
    captureSpy,
    [Symbol.dispose]: () => {
      toastSpy.mockRestore();
      captureSpy.mockRestore();
    },
  };
};

test("a first load renders the shell until the whole catalog is ready", async () => {
  startFromShell();

  const load = useI18nStore.getState().loadMessages("cs");
  const loading = useI18nStore.getState();
  expect(loading.catalog).toEqual({ status: "first-load", lang: "cs" });
  expect(selectReadyCatalog(loading)).toBeNull();
  expect(selectLang(loading)).toBe("cs");
  expect(selectLoadedLang(loading)).toBe("en");
  // Only `core` resolves before a locale is ready; any other key is a
  // missing message, which fails loudly in tests.
  expect(getCoreTranslator()("common.close")).toBe(en.common.close);
  expect(() => getTranslator()("billing.addEntry")).toThrow(
    'Message "billing.addEntry" (domain "billing") is not loaded for locale "en".',
  );

  await load;

  const ready = useI18nStore.getState();
  expect(ready.catalog).toMatchObject({ status: "ready", lang: "cs" });
  expect(selectLoadedLang(ready)).toBe("cs");
  expect(getTranslator()("billing.addEntry")).toBe(cs.billing.addEntry);
  expect(getCoreTranslator()("common.close")).toBe(cs.common.close);
});

test("a failed first load returns to the shell, and the next load retries", async () => {
  startFromShell();
  const bundleError = new TypeError(
    "Failed to fetch dynamically imported module",
  );
  const loaderSpy = spyOn(domainMessageLoaders.hu, "auth").mockRejectedValue(
    bundleError,
  );
  try {
    using reports = spyOnLoadFailureReports();
    const statuses = await catalogStatusesDuring(
      async () => await useI18nStore.getState().loadMessages("hu"),
    );

    expect(statuses).toEqual(["first-load", "shell"]);
    expect(useI18nStore.getState().catalog).toEqual({ status: "shell" });
    expect(reports.captureSpy).toHaveBeenCalledWith(bundleError, {
      fingerprintKey: "loadMessages:failure",
      scope: { type: "handler", handlerId: "loadMessages:failure" },
    });
    // The toast renders from the shell's core domain.
    expect(reports.toastSpy).toHaveBeenCalledWith({
      type: "error",
      title: en.common.languageLoadFailed,
    });

    loaderSpy.mockRestore();
    await useI18nStore.getState().loadMessages("hu");
    expect(useI18nStore.getState().catalog).toMatchObject({
      status: "ready",
      lang: "hu",
    });
  } finally {
    loaderSpy.mockRestore();
  }
});

test("a switch keeps the previous catalog rendering until the new one is ready", async () => {
  const load = useI18nStore.getState().loadMessages("cs");
  const switching = useI18nStore.getState();
  // A switch must not drop back to the shell: that is what would send the
  // app to the boot view and unmount it (and any in-progress onboarding).
  expect(switching.catalog).toMatchObject({ status: "switching", lang: "cs" });
  expect(selectReadyCatalog(switching)).toMatchObject({
    lang: "en",
    messages: en,
  });
  expect(selectLang(switching)).toBe("cs");
  expect(selectLoadedLang(switching)).toBe("en");
  expect(getTranslator()("billing.addEntry")).toBe(en.billing.addEntry);

  await load;

  const ready = useI18nStore.getState();
  expect(ready.catalog).toMatchObject({ status: "ready", lang: "cs" });
  expect(selectReadyCatalog(ready)?.messages).not.toBe(en);
  expect(getTranslator()("billing.addEntry")).toBe(cs.billing.addEntry);
});

// Holds a locale's load open until the test settles it. The folio catalog is
// the one part of a locale's load that is never cached.
const holdLocaleLoad = (lang: SupportedLanguage) => {
  const load = folioMessageLoaders[lang];
  const gate = Promise.withResolvers();
  const spy = spyOn(folioMessageLoaders, lang).mockImplementation(async () => {
    await gate.promise;
    return await load();
  });
  return {
    release: () => gate.resolve(undefined),
    fail: (error: Error) => gate.reject(error),
    [Symbol.dispose]: () => spy.mockRestore(),
  };
};

test("a switch during a switch: the newer request owns the catalog", async () => {
  using french = holdLocaleLoad("fr");
  const toFrench = useI18nStore.getState().loadMessages("fr");
  const toGerman = useI18nStore.getState().loadMessages("de");
  expect(selectLang(useI18nStore.getState())).toBe("de");

  await toGerman;
  french.release();
  await toFrench;

  const settled = useI18nStore.getState();
  expect(settled.catalog).toMatchObject({ status: "ready", lang: "de" });
  expect(selectLang(settled)).toBe("de");
  expect(getMessageLocale()).toBe("de");
});

test("a switch back to the rendered locale supersedes the switch in flight", async () => {
  using french = holdLocaleLoad("fr");
  const toFrench = useI18nStore.getState().loadMessages("fr");
  await useI18nStore.getState().loadMessages("en");

  const back = useI18nStore.getState();
  expect(back.catalog).toMatchObject({ status: "ready", lang: "en" });
  expect(selectLang(back)).toBe("en");

  french.release();
  await toFrench;
  expect(useI18nStore.getState().catalog).toMatchObject({
    status: "ready",
    lang: "en",
  });
  expect(getTranslator()("billing.addEntry")).toBe(en.billing.addEntry);
});

test("an abandoned load leaves what rendered before it", async () => {
  using french = holdLocaleLoad("fr");
  let current = true;
  const switchLoad = useI18nStore.getState().loadMessages("fr", () => current);
  current = false;
  french.release();
  await switchLoad;
  expect(useI18nStore.getState().catalog).toMatchObject({
    status: "ready",
    lang: "en",
  });
  expect(selectLang(useI18nStore.getState())).toBe("en");

  startFromShell();
  current = true;
  const firstLoad = useI18nStore.getState().loadMessages("fr", () => current);
  current = false;
  await firstLoad;
  expect(useI18nStore.getState().catalog).toEqual({ status: "shell" });
  expect(selectLang(useI18nStore.getState())).toBe("en");
});

test("a load that fails after a restored catalog leaves that catalog and reports nothing", async () => {
  using french = holdLocaleLoad("fr");
  using reports = spyOnLoadFailureReports();
  const toFrench = useI18nStore.getState().loadMessages("fr");
  applyClientDocumentLocale({
    locale: "cs",
    messages: cs,
    prefs: defaultPresentationPrefs,
  });
  french.fail(new TypeError("Failed to fetch dynamically imported module"));
  await toFrench;

  const restored = useI18nStore.getState();
  expect(restored.catalog).toMatchObject({ status: "ready", lang: "cs" });
  expect(selectLang(restored)).toBe("cs");
  expect(getTranslator()("billing.addEntry")).toBe(cs.billing.addEntry);
  expect(reports.toastSpy).not.toHaveBeenCalled();
  expect(reports.captureSpy).not.toHaveBeenCalled();
});

test("a key outside core does not compile against the core translator", () => {
  startFromShell();
  const translateCore = getCoreTranslator();
  const outsideCore = () =>
    // @ts-expect-error -- `billing` is its own domain, not part of `core`
    translateCore("billing.addEntry");

  expect(outsideCore).toThrow(
    'Message "billing.addEntry" (domain "billing") is not loaded for locale "en".',
  );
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

  expect(selectLang(useI18nStore.getState())).toBe("de");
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

test("the loaded language and its catalog advance together", async () => {
  await useI18nStore.getState().loadMessages("cs");
  const afterCs = selectReadyCatalog(useI18nStore.getState());
  expect(afterCs?.lang).toBe("cs");

  await useI18nStore.getState().loadMessages("en");
  const afterEn = selectReadyCatalog(useI18nStore.getState());
  expect(afterEn?.lang).toBe("en");
  expect(afterEn?.messages).not.toBe(afterCs?.messages);
});

// The failure cases switch to a locale no other test here loads, so its
// domains are not already cached from a successful load.
const UNLOADED_LOCALE = "lv";

const expectFailedSwitchIsReported = async (
  bundleError: Error,
): Promise<void> => {
  using reports = spyOnLoadFailureReports();
  const statuses = await catalogStatusesDuring(
    async () => await useI18nStore.getState().loadMessages(UNLOADED_LOCALE),
  );

  expect(statuses).toEqual(["switching", "ready"]);
  expect(useI18nStore.getState().catalog).toEqual({
    status: "ready",
    lang: "en",
    messages: en,
  });
  expect(reports.captureSpy).toHaveBeenCalledWith(bundleError, {
    fingerprintKey: "loadMessages:failure",
    scope: { type: "handler", handlerId: "loadMessages:failure" },
  });
  expect(reports.toastSpy).toHaveBeenCalledWith({
    type: "error",
    title: en.common.languageLoadFailed,
  });
};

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
    expect(selectLoadedLang(useI18nStore.getState())).toBe(UNLOADED_LOCALE);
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
