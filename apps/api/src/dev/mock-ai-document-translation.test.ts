import { expect, test } from "bun:test";

import { mockTranslatedSegments } from "@/api/dev/mock-ai-document-translation";
import { translationLanguageInstruction } from "@/api/lib/bilingual/ai";

test("every asked segment keeps its id and its markers", () => {
  const request = `${translationLanguageInstruction({ type: "automatic-source", targetLang: "DE" })}

Preceding segments (context only, do not return):
body:p1: [[stella-translation:a]]Heading[[/stella-translation:a]]

Segments to translate:
body:p2: [[stella-translation:b]]The rent: [[/stella-translation:b]][[stella-translation:c]]due.[[/stella-translation:c]]`;

  expect(mockTranslatedSegments(request)).toEqual([
    {
      id: "body:p2",
      text: "[[stella-translation:b]][DE] The rent: [[/stella-translation:b]][[stella-translation:c]][DE] due.[[/stella-translation:c]]",
    },
  ]);
  expect(mockTranslatedSegments("Summarise this contract.")).toBeNull();
});
