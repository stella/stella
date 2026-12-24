import { describe, expect, test } from "bun:test";

import type { AnalysisHeading } from "@stll/legal-ast/analysis";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import { createCaseDecisionViewTab } from "@/components/inspector/case-decision-view";
import { readerTargetCitation } from "@/components/legal-reader/annotations/reader-copy-text.logic";
import { decisionInspectorAnnotationTarget } from "@/features/case-law/components/case-decision-inspector-view.logic";
import { analysisReaderBreadcrumbPaths } from "@/features/case-law/components/case-viewer/analysis/reader-breadcrumb";

describe("the inspector decision citation", () => {
  test("uses one loaded decision for its court, style, date, and type", () => {
    const payload = createCaseDecisionViewTab({
      caseNumber: "56 Co 24/2026",
      country: "CZE",
      court: "Krajský soud v Plzni",
      decisionId: "decision-id",
      language: null,
      languageAlternates: null,
      slug: "56-co-24-2026-71",
    }).payload;
    expect(payload.court).toBe("Krajský soud v Plzni");
    expect(payload.route.court).toBe("krajsky-soud-v-plzni");

    const target = decisionInspectorAnnotationTarget({
      ast: null,
      decision: {
        caseNumber: "56 Co 24/2026",
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        country: "CZE",
        court: "Krajský soud v Plzni",
        decisionDate: "2026-03-18",
        decisionType: "rozsudek",
        ecli: null,
      },
      decisionId: "decision-id",
      payload,
    });

    expect(
      readerTargetCitation({ locator: null, spans: [], target })?.inline,
    ).toEqual([
      {
        text: "rozsudek Krajského soudu v Plzni ze dne 18. 3. 2026, sp. zn. 56 Co 24/2026",
        emphasis: false,
      },
    ]);
  });

  test("does not invent unavailable decision metadata before the read", () => {
    const payload = createCaseDecisionViewTab({
      caseNumber: "56 Co 24/2026",
      country: "CZE",
      court: "Krajský soud v Plzni",
      decisionId: "decision-id",
      language: null,
      languageAlternates: null,
      slug: "56-co-24-2026-71",
    }).payload;

    const target = decisionInspectorAnnotationTarget({
      ast: null,
      decision: undefined,
      decisionId: "decision-id",
      payload,
    });

    expect({
      decisionDate: target.decisionDate,
      decisionType: target.decisionType,
      ecli: target.ecli,
      name: target.name,
    }).toEqual({
      decisionDate: null,
      decisionType: null,
      ecli: null,
      name: null,
    });
  });
});

const analysisHeading = (
  id: string,
  startAnchorId: string,
  children: AnalysisHeading[] = [],
): AnalysisHeading => ({
  id,
  label: id,
  category: "reasoning",
  startAnchorId,
  endAnchorId: startAnchorId,
  annotations: [],
  children,
});

describe("the analysis reader breadcrumb fallback", () => {
  test("merges a heading into the outer heading that owns its anchor", () => {
    const model = analysisReaderBreadcrumbPaths([
      analysisHeading("Reasoning", "paragraph-1", [
        analysisHeading("First ground", "paragraph-1", [
          analysisHeading("Evidence", "paragraph-2"),
        ]),
      ]),
      analysisHeading("Outcome", "paragraph-3"),
    ]);

    expect(model.headings).toEqual([
      { anchorId: "paragraph-1", title: "Reasoning" },
      { anchorId: "paragraph-2", title: "Evidence" },
      { anchorId: "paragraph-3", title: "Outcome" },
    ]);
    expect(model.paths.get("paragraph-2")).toEqual([
      { anchorId: "paragraph-1", title: "Reasoning" },
      { anchorId: "paragraph-2", title: "Evidence" },
    ]);
    for (const path of model.paths.values()) {
      const anchors = path.map(({ anchorId }) => anchorId);
      expect(new Set(anchors).size).toBe(anchors.length);
    }
  });
});
