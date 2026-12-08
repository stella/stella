import { describe, expect, test } from "bun:test";

import {
  acceptLanguagePrimaryTag,
  extractFormattingLocale,
  extractLangFromRequest,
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
