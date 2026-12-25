// The mock model's analysis of a court decision
// (apps/api/src/handlers/case-law/analysis/generate.ts). It answers from the
// request, so what the reader shows proves which text reached the model. It
// never repeats a sentence of the decision, which the reader already shows.

import { panic } from "better-result";

import type { AnalysisOutput } from "@/api/handlers/case-law/analysis/analysis-output";

/** `formatDecisionForPrompt` puts each paragraph's anchor before its text. */
const PARAGRAPH = /^\[([^\]]+)\]/gmu;

const isAnalysisSchema = (properties: Readonly<Record<string, unknown>>) =>
  "headings" in properties &&
  "holding" in properties &&
  "abstract" in properties;

/** The answer when `properties` belong to an analysis of a decision. */
export const mockDecisionAnalysis = (
  properties: Readonly<Record<string, unknown>>,
  request: string,
): AnalysisOutput | null => {
  if (!isAnalysisSchema(properties)) {
    return null;
  }
  const anchorIds = [...request.matchAll(PARAGRAPH)].map(
    ([, anchorId]) => anchorId ?? panic("A paragraph without an anchor"),
  );
  const first = anchorIds.at(0);
  const last = anchorIds.at(-1);
  if (first === undefined || last === undefined) {
    return null;
  }
  return {
    headings: [
      {
        id: "decision",
        label: "Mock reading",
        category: "reasoning",
        startAnchorId: first,
        endAnchorId: last,
        annotations: [],
      },
    ],
    holding: [
      {
        text: `Mock holding from ${String(anchorIds.length)} paragraphs.`,
        anchors: [{ startAnchorId: last, endAnchorId: last }],
      },
    ],
    abstract: [
      {
        text: `Mock abstract from ${String(anchorIds.length)} paragraphs.`,
        anchors: [{ startAnchorId: first, endAnchorId: first }],
      },
    ],
    topics: [],
  };
};
