// The mock model's answers while a person writes a template
// (apps/api/src/lib/templates/suggest-template-fields.ts and
// apps/api/src/lib/ai-change-summary.ts). Both answer from the request, so
// what a screen shows proves which words reached the model.

import type * as v from "valibot";

import type { changeSummarySchema } from "@/api/lib/ai-change-summary";
import type { fieldSuggestionsSchema } from "@/api/lib/templates/suggest-template-fields";

const SELECTED = /The user selected this exact text: "(?<text>[^"]+)"/u;

/** One field for the words the person selected; nothing for other requests. */
export const mockFieldSuggestions = (
  request: string,
): v.InferOutput<typeof fieldSuggestionsSchema>["suggestions"] => {
  const text = SELECTED.exec(request)?.groups?.["text"];
  return text === undefined
    ? []
    : [
        {
          literalText: text,
          fieldPath: "suggested_field",
          inputType: "text",
          label: `Instead of ${text}`,
          hint: null,
          exampleValue: text,
          aiPrompt: null,
        },
      ];
};

const VERSION_DIFF = "Diff between the previous and the new version";

/** Names the lines the new version no longer has. */
export const mockVersionSummary = (
  request: string,
): v.InferOutput<typeof changeSummarySchema> | null =>
  request.startsWith(VERSION_DIFF)
    ? {
        summary: `No longer there: ${request
          .split("\n")
          .flatMap((line) => (line.startsWith("- ") ? [line.slice(2)] : []))
          .join("; ")}`,
      }
    : null;

/** The answer when `properties` belong to one of the two requests above. */
export const mockTemplateAnswer = (
  properties: Readonly<Record<string, unknown>>,
  request: string,
) => {
  if (
    "suggestions" in properties &&
    JSON.stringify(properties["suggestions"]).includes("literalText")
  ) {
    return { suggestions: mockFieldSuggestions(request) };
  }
  return "summary" in properties ? mockVersionSummary(request) : null;
};
