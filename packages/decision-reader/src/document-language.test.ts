import { expect, test } from "bun:test";

import { documentLanguageProps } from "./document-language";

test("a document's text runs the way its own language does", () => {
  expect(documentLanguageProps("cs")).toEqual({ dir: "ltr", lang: "cs" });
  expect(documentLanguageProps("pt-BR")).toEqual({ dir: "ltr", lang: "pt-BR" });
  expect(documentLanguageProps("ar")).toEqual({ dir: "rtl", lang: "ar" });
  expect(documentLanguageProps("he-IL")).toEqual({ dir: "rtl", lang: "he-IL" });
});
