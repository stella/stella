import { expect, test } from "bun:test";
import * as v from "valibot";

import { mockDecisionAnalysis } from "@/api/dev/mock-ai-decision-analysis";
import {
  ANALYSIS_OUTPUT_JSON_SCHEMA,
  analysisOutputSchema,
} from "@/api/handlers/case-law/analysis/analysis-output";
import { formatDecisionForPrompt } from "@/api/lib/case-law/analysis-prompt";

const request = `Court: Invented court\n\n${formatDecisionForPrompt([
  { anchorId: "p1", plainText: "JUDGMENT", type: "heading" },
  { anchorId: "p2", plainText: "   ", type: "paragraph" },
  {
    anchorId: "p3",
    plainText: "The claim is dismissed.",
    type: "paragraph",
    number: 3,
  },
])}`;

test("an analysis cites the paragraphs the request carried", () => {
  const answer = mockDecisionAnalysis(
    ANALYSIS_OUTPUT_JSON_SCHEMA.properties ?? {},
    request,
  );
  const { holding, abstract } = v.parse(analysisOutputSchema, answer);
  expect(holding).toEqual([
    {
      text: "Mock holding from 2 paragraphs.",
      anchors: [{ startAnchorId: "p3", endAnchorId: "p3" }],
    },
  ]);
  expect(abstract).toEqual([
    {
      text: "Mock abstract from 2 paragraphs.",
      anchors: [{ startAnchorId: "p1", endAnchorId: "p1" }],
    },
  ]);
});

test("other requests are left to their own answers", () => {
  expect(mockDecisionAnalysis({ summary: {} }, request)).toBeNull();
});
