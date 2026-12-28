import { describe, expect, test } from "bun:test";

import { UI_LOCALES } from "@stll/locales";

import { catalogOf } from "./catalog-messages";
import { linesForAnotherSystem, systemsNamed } from "./system-wording";

/**
 * The system a string is written for, from the end of its key: `Mac`;
 * `Windows`; `Pc`, every system but the Mac. A string without one is shown
 * everywhere. The signing dialog's strings name the keychain and carry a
 * `CertificateStore` twin that the dialog reads elsewhere.
 */
const writtenFor = (key: string, messages: ReadonlyMap<string, string>) => {
  if (key.endsWith("Mac") || messages.has(`${key}CertificateStore`)) {
    return "mac";
  }
  return key.endsWith("Windows") || key.endsWith("Pc") ? "windows" : "every";
};

describe("a string that names one system is shown only there", () => {
  for (const locale of UI_LOCALES) {
    test(locale, () => {
      const messages = catalogOf(locale);
      const misplaced = [...messages].filter(([key, text]) => {
        const named = systemsNamed(text);
        // Both at once is a sentence about the systems themselves.
        return named.length === 1 && named.at(0) !== writtenFor(key, messages);
      });
      expect(misplaced).toEqual([]);
    });
  }
});

test("the words are told apart in every language's form", () => {
  for (const line of ["na Macu", "Macen", "„Mac“ kompiuteryje", "Klíčenka"]) {
    expect(linesForAnotherSystem(line, "windows")).toEqual([line]);
    expect(linesForAnotherSystem(line, "mac")).toEqual([]);
  }
  for (const line of ["Windowsi sätted", "ustawienia systemu Windows"]) {
    expect(linesForAnotherSystem(line, "mac")).toEqual([line]);
  }
  for (const line of ["Machen Sie weiter", "Window titles", "macht nichts"]) {
    expect(systemsNamed(line)).toEqual([]);
  }
});
