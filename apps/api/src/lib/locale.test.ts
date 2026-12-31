import { describe, expect, test } from "bun:test";

import {
  acceptLanguagePrimaryTag,
  extractFormattingLocale,
  extractKnownUiLocale,
  extractLangFromRequest,
  interfaceLanguageFallbackSentence,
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
  });

  test("returns null when no language is named or the language is unknown", () => {
    expect(extractKnownUiLocale(undefined)).toBeNull();
    expect(extractKnownUiLocale(new Request("http://localhost"))).toBeNull();
    expect(extractKnownUiLocale(withHeader("*"))).toBeNull();
    expect(extractKnownUiLocale(withHeader("zz"))).toBeNull();
    expect(extractKnownUiLocale(withHeader("ja-JP"))).toBeNull();
  });
});

describe("interfaceLanguageFallbackSentence", () => {
  test("names the interface language in English when known", () => {
    expect(interfaceLanguageFallbackSentence("cs")).toBe(
      "If the text itself does not clearly determine its language (for example, it is very short or spelled the same in multiple languages), use Czech (the reader's interface language) rather than any other context; if it is clearly in another language, keep that language.",
    );
    expect(interfaceLanguageFallbackSentence("en")).toContain("use English");
  });

  test("returns null when no interface language is known", () => {
    expect(interfaceLanguageFallbackSentence(null)).toBeNull();
    expect(interfaceLanguageFallbackSentence(undefined)).toBeNull();
  });
});
