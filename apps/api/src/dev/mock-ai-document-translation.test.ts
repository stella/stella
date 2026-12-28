import { expect, test } from "bun:test";

import { mockTranslatedSegments } from "@/api/dev/mock-ai-document-translation";
import {
  cellTaggedText,
  keepsBracketMarks,
  unwrapCellTranslation,
} from "@/api/handlers/workspaces/cells/translate-marks";
import { translationLanguageInstruction } from "@/api/lib/bilingual/ai";
import { documentPrompt, promptDirective } from "@/api/lib/prompt-safety";

test("every asked segment keeps its id and its markers", () => {
  const direction = translationLanguageInstruction({
    type: "explicit-source",
    sourceLang: "EN",
    targetLang: "DE",
  });
  const preceding =
    "body:p1: [[stella-translation:a]]Heading[[/stella-translation:a]]";
  const segment =
    "body:p2: [[stella-translation:b]]The rent: [[/stella-translation:b]][[stella-translation:c]]due.[[/stella-translation:c]]";
  const request = documentPrompt`${promptDirective(direction)}

Preceding segments (context only, do not return):
${preceding}

Segments to translate:
${segment}`;

  expect(mockTranslatedSegments(request)).toEqual([
    {
      id: "body:p2",
      text: "[[stella-translation:b]][DE] The rent: [[/stella-translation:b]][[stella-translation:c]][DE] due.[[/stella-translation:c]]",
    },
  ]);
  expect(mockTranslatedSegments("Summarise this contract.")).toBeNull();
});

const language = translationLanguageInstruction({
  type: "automatic-source",
  targetLang: "DE",
});

test("a table answer comes back translated with its own bracket marks only", () => {
  const answer = "Thirty days [page 2]";
  const segment = `field: ${cellTaggedText(answer)}`;
  const [cell] =
    mockTranslatedSegments(
      documentPrompt`${promptDirective(language)}\n\nSegments to translate:\n${segment}`,
    ) ?? [];
  const text = unwrapCellTranslation(cell?.text ?? "");

  expect(text).toBe(`DE: ${answer}`);
  expect(keepsBracketMarks(answer, text ?? "")).toBe(true);
});
