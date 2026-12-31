import { describe, expect, test } from "bun:test";

import {
  acceptLanguagePrimaryTag,
  extractFormattingLocale,
  extractKnownUiLocale,
  extractLangFromRequest,
  interfaceLanguageFallback,
} from "./locale";

describe("request locale preferences", () => {
  test("keeps message language independent from regional formatting", () => {
    const request = new Request("https://api.example.test", {
      headers: {
        "Accept-Language": "ar",
        "X-Stella-Formatting-Locale": "en-IN",
      },
    });

    expect(extractLangFromRequest(request)).toBe("ar");
    expect(extractFormattingLocale(request)).toBe("en-IN");
  });

  test("falls back to Accept-Language when the formatting header is unsupported", () => {
    const request = new Request("https://api.example.test", {
      headers: {
        "Accept-Language": "de-DE",
        "X-Stella-Formatting-Locale": "ja-JP",
      },
    });

    expect(extractFormattingLocale(request)).toBe("de-DE");
  });

  test("preserves Unicode formatting extensions from legacy clients", () => {
    const request = new Request("https://api.example.test", {
      headers: {
        "Accept-Language": "ar-SA-u-ca-gregory-nu-arab",
      },
    });

    expect(extractFormattingLocale(request)).toBe("ar-SA-u-ca-gregory-nu-arab");
  });
});

test("the caller's first Accept-Language tag is read as sent", () => {
  const withHeader = (value: string) =>
    new Request("http://localhost", { headers: { "accept-language": value } });
  expect(acceptLanguagePrimaryTag(withHeader("ga-IE,en;q=0.8"))).toBe("ga-IE");
  expect(acceptLanguagePrimaryTag(withHeader("cs_CZ;q=0.9"))).toBe("cs-CZ");
  expect(acceptLanguagePrimaryTag(new Request("http://localhost"))).toBeNull();
  expect(acceptLanguagePrimaryTag(undefined)).toBeNull();
});

describe("extractKnownUiLocale", () => {
  const withHeader = (value: string) =>
    new Request("http://localhost", { headers: { "accept-language": value } });

  test("returns the matched UI locale when the header explicitly names one", () => {
    expect(extractKnownUiLocale(withHeader("cs"))).toBe("cs");
    expect(extractKnownUiLocale(withHeader("cs-CZ,en;q=0.8"))).toBe("cs");
    expect(extractKnownUiLocale(withHeader("CS"))).toBe("cs");
    expect(extractKnownUiLocale(withHeader("en-US,en;q=0.9"))).toBe("en");
    expect(extractKnownUiLocale(withHeader("pt-BR"))).toBe("pt-BR");
    expect(extractKnownUiLocale(withHeader("en;q=0.5,cs;q=0.9"))).toBe("cs");
  });

  test("returns null when no language is named or the language is unknown", () => {
    expect(extractKnownUiLocale(undefined)).toBeNull();
    expect(extractKnownUiLocale(new Request("http://localhost"))).toBeNull();
    expect(extractKnownUiLocale(withHeader("*"))).toBeNull();
    expect(extractKnownUiLocale(withHeader("zz"))).toBeNull();
    expect(extractKnownUiLocale(withHeader("ja-JP"))).toBeNull();
  });
});

describe("interfaceLanguageFallback", () => {
  test("names the text and the interface language", () => {
    expect(
      interfaceLanguageFallback({ locale: "cs", subject: "column name" }),
    ).toBe(
      "If the column name is clearly in one language, keep that language. If it could be in several, because it is short or spelled the same, write in Czech, the reader's interface language.",
    );
  });

  test("says nothing when the interface language is not known", () => {
    for (const locale of [null, undefined]) {
      expect(
        interfaceLanguageFallback({ locale, subject: "column name" }),
      ).toBeNull();
    }
  });
});
