import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import nodePath from "node:path";
import { createTranslator } from "use-intl/core";

import {
  CASE_LAW_ANALYSIS_FAILURE_CODES,
  CASE_LAW_ANALYSIS_UNAVAILABLE_CODES,
} from "@stll/api-contract";

import {
  ORGANIZATION_PROVIDER_KEYS,
  providerLabel as organizationProviderLabel,
} from "@/components/ai-config-role-models.logic";
import type { ProviderValue } from "@/components/ai-config-role-models.logic";
import ar from "@/i18n/langs/ar.json";
import cs from "@/i18n/langs/cs.json";
import de from "@/i18n/langs/de.json";
import en from "@/i18n/langs/en.json";
import es from "@/i18n/langs/es.json";
import et from "@/i18n/langs/et.json";
import fr from "@/i18n/langs/fr.json";
import hu from "@/i18n/langs/hu.json";
import it from "@/i18n/langs/it.json";
import lt from "@/i18n/langs/lt.json";
import lv from "@/i18n/langs/lv.json";
import pl from "@/i18n/langs/pl.json";
import ptBR from "@/i18n/langs/pt-BR.json";
import sk from "@/i18n/langs/sk.json";

import {
  ANALYSIS_KEYED_FAILURE_MESSAGE,
  ANALYSIS_UNAVAILABLE_MESSAGE,
  analysisErrorMessage,
  analysisLanguageVersion,
  analysisRetryAt,
  providerLabel,
} from "./analysis-error.logic";

const LANGS_DIR = nodePath.resolve(
  import.meta.dir,
  "../../../../../i18n/langs",
);

// Every catalog the app ships, so a locale whose sentence forgets the key
// distinction fails here rather than reading as the platform's fault.
// Typed as the source catalog: every locale carries its keys, so a locale
// that lost one fails to compile here too.
const catalogs: readonly { locale: string; messages: typeof en }[] = [
  { locale: "ar", messages: ar },
  { locale: "cs", messages: cs },
  { locale: "de", messages: de },
  { locale: "en", messages: en },
  { locale: "es", messages: es },
  { locale: "et", messages: et },
  { locale: "fr", messages: fr },
  { locale: "hu", messages: hu },
  { locale: "it", messages: it },
  { locale: "lt", messages: lt },
  { locale: "lv", messages: lv },
  { locale: "pl", messages: pl },
  { locale: "pt-BR", messages: ptBR },
  { locale: "sk", messages: sk },
];

const aiConfigEn = createTranslator({
  locale: "en",
  messages: en,
  namespace: "organization.aiConfig",
});
const labelEn = (provider: ProviderValue) =>
  organizationProviderLabel(provider, (key) => aiConfigEn(key));

const keyedCodes = CASE_LAW_ANALYSIS_FAILURE_CODES.filter(
  (code) => code !== "failed",
);

describe("analysis error messages", () => {
  test("every failed-run code but the generic one names whose key the run used", () => {
    expect(Object.keys(ANALYSIS_KEYED_FAILURE_MESSAGE).toSorted()).toEqual(
      [...keyedCodes].toSorted(),
    );
  });

  test("the catalogs under test are exactly the shipped ones", () => {
    const shipped = readdirSync(LANGS_DIR)
      .filter((file) => file.endsWith(".json"))
      .map((file) => file.replace(/\.json$/u, ""))
      .toSorted();
    expect(catalogs.map(({ locale }) => locale).toSorted()).toEqual(shipped);
  });

  for (const { locale, messages } of catalogs) {
    test(`an organization's own key and the platform's read differently in ${locale}`, () => {
      const t = createTranslator({ locale, messages });
      for (const code of keyedCodes) {
        const own = analysisErrorMessage(
          {
            kind: "failed",
            code,
            key: { source: "organization", provider: "google" },
          },
          labelEn,
        );
        const platform = analysisErrorMessage(
          { kind: "failed", code, key: { source: "platform" } },
          labelEn,
        );
        if (own.kind !== "keyed" || platform.kind !== "keyed") {
          throw new Error(`expected keyed messages for ${code}`);
        }
        const ownText = t(own.key, own.values);
        const platformText = t(platform.key, platform.values);
        expect(ownText).toContain("Google");
        expect(platformText).not.toContain("Google");
        expect(platformText).not.toBe(ownText);
      }
    });
  }

  test("an incomplete answer on an organization's Google key says so", () => {
    const t = createTranslator({ locale: "en", messages: en });
    const message = analysisErrorMessage(
      {
        kind: "failed",
        code: "answer_incomplete",
        key: { source: "organization", provider: "google" },
      },
      labelEn,
    );
    if (message.kind !== "keyed") {
      throw new Error("expected a keyed message");
    }
    expect(t(message.key, message.values)).toBe(
      "Your organization's Google key returned an incomplete answer.",
    );
  });

  test("a generic failure and an unreadable answer use the generic message", () => {
    expect(
      analysisErrorMessage(
        { kind: "failed", code: "failed", key: { source: "platform" } },
        labelEn,
      ),
    ).toEqual({ kind: "generic" });
    expect(analysisErrorMessage({ kind: "unreadable" }, labelEn)).toEqual({
      kind: "generic",
    });
  });

  test("each reason the server will never analyse a decision reads as its own sentence", () => {
    const keys = CASE_LAW_ANALYSIS_UNAVAILABLE_CODES.map((code) => {
      const message = analysisErrorMessage(
        { kind: "unavailable", code },
        labelEn,
      );
      if (message.kind !== "unavailable") {
        throw new Error(`expected an unavailable message for ${code}`);
      }
      return message.key;
    });
    expect(keys).toEqual(
      CASE_LAW_ANALYSIS_UNAVAILABLE_CODES.map(
        (code) => ANALYSIS_UNAVAILABLE_MESSAGE[code],
      ),
    );
    expect(new Set(keys).size).toBe(CASE_LAW_ANALYSIS_UNAVAILABLE_CODES.length);
  });

  for (const { locale, messages } of catalogs) {
    test(`an unsupported language names the analysis languages in ${locale}`, () => {
      const t = createTranslator({ locale, messages });
      const text = t("caseLaw.analysis.errors.languageUnsupported", {
        languages: "Czech, Slovak, German, English, and Polish",
      });
      expect(text).toContain("Czech, Slovak, German, English, and Polish");
      expect(text).not.toContain("{");
      const offer = t("caseLaw.analysis.errors.openLanguageVersion", {
        language: "English",
      });
      expect(offer).toContain("English");
      expect(offer).not.toContain("{");
    });
  }

  test("the version offered for analysis is the reader's preferred one an analysis can be made in", () => {
    const versions = [
      { id: "bg", language: "bg" },
      { id: "cs", language: "cs" },
      { id: "de", language: "de" },
      { id: "el", language: "el" },
      { id: "en", language: "en" },
      { id: "fr", language: "fr" },
    ];
    // English UI, practising in Czechia: English first.
    expect(analysisLanguageVersion(versions, ["en", "cs"])?.id).toBe("en");
    // A French UI: French has no prompt, so the next reading language does.
    expect(analysisLanguageVersion(versions, ["fr", "cs"])?.id).toBe("cs");
    // No reading language has a version an analysis can be made in: the
    // first such version still opens the way.
    expect(
      analysisLanguageVersion(
        versions.filter(({ language }) => language !== "cs"),
        ["el", "fr"],
      )?.id,
    ).toBe("de");
    expect(
      analysisLanguageVersion(
        [
          { id: "el", language: "el" },
          { id: "fr", language: "fr" },
        ],
        ["en"],
      ),
    ).toBeNull();
  });

  for (const { locale, messages } of catalogs) {
    test(`unavailable reasons remain distinct and readable in ${locale}`, () => {
      const t = createTranslator({ locale, messages });
      const rendered = CASE_LAW_ANALYSIS_UNAVAILABLE_CODES.map((code) => {
        const message = analysisErrorMessage(
          { kind: "unavailable", code },
          labelEn,
        );
        if (message.kind !== "unavailable") {
          return panic("Unavailable analysis must preserve its reason");
        }
        const text = t(message.key, {
          languages: "Czech, Slovak, German, English, and Polish",
        });
        expect(text).not.toBe(message.key);
        expect(text.length).toBeGreaterThan(20);
        return text;
      });
      expect(new Set(rendered).size).toBe(
        CASE_LAW_ANALYSIS_UNAVAILABLE_CODES.length,
      );
    });
  }

  test("only a failed run whose provider named a retry time has one", () => {
    const retryAt = new Date("2026-10-16T19:30:00.000Z");
    const key = { source: "organization", provider: "google" } as const;

    expect(
      analysisRetryAt({
        kind: "failed",
        code: "provider_refused",
        key,
        retryAt,
      }),
    ).toEqual(retryAt);
    expect(
      analysisRetryAt({ kind: "failed", code: "provider_refused", key }),
    ).toBeUndefined();
    expect(analysisRetryAt({ kind: "unreadable" })).toBeUndefined();
  });

  for (const { locale, messages } of catalogs) {
    test(`the time to retry after reads in the sentence in ${locale}`, () => {
      const t = createTranslator({ locale, messages });
      const text = t("caseLaw.analysis.errors.retryAfter", {
        time: "16 Oct 2026, 21:30",
      });
      expect(text).toContain("16 Oct 2026, 21:30");
      expect(text).not.toContain("{");
    });
  }

  test("a provider is named as organization settings name it, and an unknown one as given", () => {
    for (const provider of ORGANIZATION_PROVIDER_KEYS) {
      expect(providerLabel(provider, labelEn)).not.toBe(provider);
    }
    expect(providerLabel("google", labelEn)).toBe("Google");
    expect(providerLabel("openai_compatible", labelEn)).toBe(
      "OpenAI-compatible server",
    );
    expect(providerLabel("some-gateway", labelEn)).toBe("some-gateway");
  });
});
