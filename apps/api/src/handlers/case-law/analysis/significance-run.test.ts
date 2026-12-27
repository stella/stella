import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import type { DecisionAnalysisV4 } from "@stll/legal-ast/analysis";
import {
  analysisLayersOf,
  isSignificanceCurrent,
} from "@stll/legal-ast/analysis";

import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { toSafeId } from "@/api/lib/branded-types";
import type { AnalysisStore } from "@/api/lib/case-law/analysis-store";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import type { CitationGraphFacts } from "./significance";
import {
  graphFingerprintOf,
  recordedDecisionsOf,
  SIGNIFICANCE_PROMPT_VERSION,
} from "./significance";
import {
  readAnalysisSignificance,
  refreshSignificance,
} from "./significance-run";

// A finished current-format analysis with no significance yet: exactly what a
// refresh would otherwise go on to write.
const analysis = {
  version: 4,
  generatedAt: "2026-10-12T09:00:00.000Z",
  model: "test-model",
  inputFingerprint: "fingerprint",
  tree: [],
  holding: { spans: [{ text: "Pravidlo.", anchors: [] }], language: "cs" },
  abstract: { spans: [{ text: "Abstrakt.", anchors: [] }], language: "cs" },
  topics: [],
} satisfies DecisionAnalysisV4;

// A fast-role key, so nothing but the deployment's own setting stands
// between this refresh and a model.
const orgAIConfig = {
  providers: [{ provider: "openai", apiKey: "test-api-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
} satisfies OrgAIConfig;

describe("refreshing a decision's significance", () => {
  test("with derived AI off, asks no model", async () => {
    const admitted: string[] = [];

    await refreshSignificance({
      safeDb: createScopedDbMock({}).safeDb,
      admitModelAction: async () => {
        admitted.push("admit");
        return panic("A refresh with derived AI off must not admit a model");
      },
      analysis,
      contentHash: null,
      decisionId: toSafeId<"caseLawDecision">(
        "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
      ),
      derivedAi: false,
      organizationId: toSafeId<"organization">("org_test"),
      orgAIConfig,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
      promptCachingEnabled: false,
    });

    expect(admitted).toEqual([]);
  });

  const decisionId = toSafeId<"caseLawDecision">(
    "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
  );
  // No incoming link is recorded.
  const uncited: CitationGraphFacts = {
    recordedDecisions: recordedDecisionsOf([], false),
    decisionId,
    citedByCount: 0,
    treatmentCounts: asTestRaw({}),
    countsByCourtTier: [],
    laterNegativeCount: 0,
    reportedInCollection: false,
    citingDecisionIds: [],
  };
  const uncitedFingerprint = graphFingerprintOf(uncited);
  const refreshUncited = async (
    stored: DecisionAnalysisV4,
    facts: CitationGraphFacts = uncited,
  ) => {
    const saved: DecisionAnalysisV4[] = [];
    await refreshSignificance({
      safeDb: createScopedDbMock({}).safeDb,
      admitModelAction: async () =>
        panic("An uncited decision must not admit a model"),
      analysis: stored,
      contentHash: null,
      decisionId,
      derivedAi: true,
      organizationId: toSafeId<"organization">("org_test"),
      orgAIConfig,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
      promptCachingEnabled: false,
      readGraphFacts: async () => facts,
      store: asTestRaw<AnalysisStore>({
        save: async ({
          analysis: written,
        }: {
          analysis: DecisionAnalysisV4;
        }) => {
          saved.push(written);
          return true;
        },
      }),
    });
    return saved;
  };

  test("an empty graph stores no significance and calls no model", async () => {
    expect(await refreshUncited(analysis)).toEqual([]);
  });

  test("a graph timeout preserves the document without serving or clearing the statement", async () => {
    const stored = {
      ...analysis,
      significance: {
        text: "Later courts followed this ruling.",
        language: "en",
        graphFingerprint: "old",
        generatedAt: analysis.generatedAt,
        model: analysis.model,
        promptVersion: SIGNIFICANCE_PROMPT_VERSION,
      },
    } satisfies DecisionAnalysisV4;
    let reads = 0;
    const result = await readAnalysisSignificance(
      stored,
      decisionId,
      async () => {
        reads += 1;
        throw new DOMException("Graph read timed out", "TimeoutError");
      },
    );
    expect(result.analysis).toEqual(analysis);
    expect(await result.readGraphFacts(decisionId)).toBeNull();
    expect(reads).toBe(1);
  });

  test("clears a stale statement when the graph becomes empty", async () => {
    const filler = {
      ...analysis,
      significance: {
        text: "Toto rozhodnutí nebylo dosud citováno.",
        language: "cs",
        graphFingerprint: "a-different-graph",
        generatedAt: "2026-10-12T09:00:00.000Z",
        model: "test-model",
        promptVersion: SIGNIFICANCE_PROMPT_VERSION,
      },
    } satisfies DecisionAnalysisV4;

    const read = await readAnalysisSignificance(
      filler,
      decisionId,
      async () => uncited,
    );
    expect(read.analysis).toEqual(analysis);
    const saved = await refreshUncited(filler);

    expect(saved).toEqual([analysis]);
  });

  test("replaces a legacy statement when the organization has no classify model", async () => {
    const filler = {
      ...analysis,
      significance: {
        text: "Toto rozhodnutí nebylo dosud citováno.",
        language: "cs",
        graphFingerprint: uncitedFingerprint,
        generatedAt: "2026-10-12T09:00:00.000Z",
        model: "test-model",
        promptVersion: SIGNIFICANCE_PROMPT_VERSION,
      },
    } satisfies DecisionAnalysisV4;
    const saved: DecisionAnalysisV4[] = [];

    await refreshSignificance({
      safeDb: createScopedDbMock({}).safeDb,
      admitModelAction: async () =>
        panic("An uncited decision must not admit a model"),
      analysis: filler,
      contentHash: null,
      decisionId,
      derivedAi: true,
      organizationId: toSafeId<"organization">("org_without_ai"),
      orgAIConfig: null,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
      promptCachingEnabled: false,
      readGraphFacts: async () => uncited,
      store: asTestRaw<AnalysisStore>({
        save: async ({
          analysis: written,
        }: {
          analysis: DecisionAnalysisV4;
        }) => {
          saved.push(written);
          return true;
        },
      }),
    });

    expect(saved).toEqual([analysis]);
  });

  test("a stored none is absent on read and is not written again", async () => {
    const none = {
      ...analysis,
      significance: {
        kind: "none",
        graphFingerprint: uncitedFingerprint,
        generatedAt: "2026-10-12T09:00:00.000Z",
      },
    } satisfies DecisionAnalysisV4;

    expect(await refreshUncited(none)).toEqual([]);
    const read = await readAnalysisSignificance(none, decisionId);
    expect(read.analysis).toEqual(analysis);
    expect(analysisLayersOf(none).significance).toBeNull();
    expect(
      isSignificanceCurrent({
        analysis: none,
        graphFingerprint: uncitedFingerprint,
        promptVersion: SIGNIFICANCE_PROMPT_VERSION,
      }),
    ).toBe(false);
    expect(
      isSignificanceCurrent({
        analysis: none,
        graphFingerprint: "a-citing-decision-arrived",
        promptVersion: SIGNIFICANCE_PROMPT_VERSION,
      }),
    ).toBe(false);
  });
});
