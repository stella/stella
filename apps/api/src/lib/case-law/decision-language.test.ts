import { describe, expect, test } from "bun:test";

import { authenticLanguageTag } from "@/api/lib/case-law/decision-language";
import { AUTHORITY_LANGUAGE_TAGS } from "@/api/lib/case-law/decision-language-sql";

// The database reads the language of the case through a spelled-out table;
// it must say what `authenticLanguageTag` says for every code it holds.
test("the database's authority-code table reads every code as the API does", () => {
  for (const [authority, tag] of Object.entries(AUTHORITY_LANGUAGE_TAGS)) {
    expect(authenticLanguageTag(authority)).toBe(tag);
  }
  expect(Object.keys(AUTHORITY_LANGUAGE_TAGS)).toHaveLength(24);
});

describe("the language of the case a notice states", () => {
  test("reads the authority code a notice states as a row language", () => {
    expect(authenticLanguageTag("ENG")).toBe("en");
    expect(authenticLanguageTag("DEU")).toBe("de");
    expect(authenticLanguageTag("ces")).toBe("cs");
    expect(authenticLanguageTag(null)).toBeNull();
    expect(authenticLanguageTag("not a code")).toBeNull();
  });
});
