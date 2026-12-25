import { expect, test } from "bun:test";

import {
  answerMockTranslation,
  mockTranslatedRows,
  mockTranslatedSegments,
} from "@/api/dev/mock-ai-document-translation";
import {
  cellTaggedText,
  keepsBracketMarks,
  unwrapCellTranslation,
} from "@/api/handlers/workspaces/cells/translate-marks";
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

const language = translationLanguageInstruction({
  type: "automatic-source",
  targetLang: "DE",
});

test("a table answer comes back translated with its own bracket marks only", () => {
  const answer = "Thirty days [page 2]";
  const [cell] =
    mockTranslatedSegments(
      `${language}\n\nSegments to translate:\nfield: ${cellTaggedText(answer)}`,
    ) ?? [];
  const text = unwrapCellTranslation(cell?.text ?? "");

  expect(text).toBe(`DE: ${answer}`);
  expect(keepsBracketMarks(answer, text ?? "")).toBe(true);
});

test("every row of a two-column document keeps its number and its spans", () => {
  const inline = JSON.stringify([
    { type: "text", id: "a", text: "The rent: " },
    { type: "control", kind: "tab" },
    { type: "text", id: "b", text: "due." },
  ]);
  const request = `Input document:
Target language: FR.${language}

Glossary:
(none)

Preceding rows (context only):
(start of document)

Formatted rows to translate:
#2: ${inline}

Contract repair: return every listed row.`;

  expect(mockTranslatedRows(request)).toEqual({
    items: [
      {
        n: 2,
        spans: [
          { id: "a", text: "[DE] The rent: " },
          { id: "b", text: "due." },
        ],
      },
    ],
  });
  expect(mockTranslatedRows("Summarise this contract.")).toBeNull();
});

test("the layout and the terms of a two-column document are left to the caller", async () => {
  expect(
    await answerMockTranslation(
      `Input document:\nRent${language}\n\n#1 [body] (DECIDE) Rent`,
    ),
  ).toEqual({ rows: [] });
  expect(
    await answerMockTranslation(
      `Input document:\nRent${language}\n\nDefined terms found:\n(none)`,
    ),
  ).toEqual({ terms: [] });
  expect(await answerMockTranslation("Summarise this contract.")).toBeNull();
});
