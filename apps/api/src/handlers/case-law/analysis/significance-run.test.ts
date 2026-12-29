/**
 * What later courts made of a decision is stated only for the citations it was
 * written from. For a decision nobody cites, a stored statement is taken off
 * without asking a model; a reader never sees one that no longer applies.
 */

import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { DecisionAnalysisV4 } from "@stll/legal-ast/analysis";
import { isSignificanceCurrent } from "@stll/legal-ast/analysis";

import type { SafeDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createDbAnalysisStore } from "@/api/lib/case-law/analysis-store-core";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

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

const WRITTEN_AT = "2026-10-12T09:00:00.000Z";

/** A finished analysis that states no significance. */
const ANALYSIS = {
  version: 4,
  generatedAt: WRITTEN_AT,
  model: "test-model",
  inputFingerprint: "fingerprint",
  tree: [],
  holding: { spans: [{ text: "Pravidlo.", anchors: [] }], language: "cs" },
  abstract: { spans: [{ text: "Abstrakt.", anchors: [] }], language: "cs" },
  topics: [],
} satisfies DecisionAnalysisV4;

const withStatement = (graphFingerprint: string) =>
  ({
    ...ANALYSIS,
    significance: {
      text: "Toto rozhodnutí nebylo dosud citováno.",
      language: "cs",
      graphFingerprint,
      generatedAt: WRITTEN_AT,
      model: "test-model",
      promptVersion: SIGNIFICANCE_PROMPT_VERSION,
    },
  }) satisfies DecisionAnalysisV4;

const OWN_KEY = {
  providers: [{ provider: "openai", apiKey: "test-api-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
} satisfies OrgAIConfig;

const sourceId = createSafeId<"caseLawSource">();
const organizationId = mintAuthProviderId<"organization">();

let database: TestDatabase;
let decisionId: SafeId<"caseLawDecision">;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await database
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: sourceId }));
}, 120_000);

beforeEach(() => {
  decisionId = createSafeId<"caseLawDecision">();
});

afterAll(async () => {
  await database.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
  await releaseTestDb();
});

/** The citations of a decision nobody cites. */
const uncited = (): CitationGraphFacts => ({
  recordedDecisions: recordedDecisionsOf([], false),
  decisionId,
  citedByCount: 0,
  treatmentCounts: asTestRaw({}),
  countsByCourtTier: [],
  laterNegativeCount: 0,
  reportedInCollection: false,
  citingDecisionIds: [],
});

const storeDecision = async (analysis: DecisionAnalysisV4) => {
  await database.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    caseNumber: decisionId,
    country: "CZE",
    language: "cs",
    court: "Nejvyšší soud",
    analysis,
  });
};

const storedAnalysis = async () =>
  (
    await database
      .select({ analysis: caseLawDecisions.analysis })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, decisionId))
  ).at(0)?.analysis;

type RefreshOptions = {
  derivedAi?: boolean;
  orgAIConfig?: OrgAIConfig | null;
  /** Runs while the citations are read. */
  whileReading?: () => Promise<void>;
};

/** Refreshes what a reader of `opened` was shown; no model may be asked. */
const refresh = async (
  opened: DecisionAnalysisV4,
  {
    derivedAi = true,
    orgAIConfig = OWN_KEY,
    whileReading,
  }: RefreshOptions = {},
) => {
  await refreshSignificance({
    safeDb: asTestRaw<SafeDb>(async () =>
      panic("The refresh reads and writes only through its store"),
    ),
    admitModelAction: async () => panic("No model may be asked"),
    analysis: opened,
    contentHash: null,
    decisionId,
    derivedAi,
    organizationId,
    orgAIConfig,
    orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
    promptCachingEnabled: false,
    readGraphFacts: async () => {
      await whileReading?.();
      return uncited();
    },
    store: createDbAnalysisStore(database),
  });
};

/** Written for these very citations, or before the last one went away. */
const STATEMENTS = {
  current: () => withStatement(graphFingerprintOf(uncited())),
  older: () => withStatement("old"),
};

test.each([
  { which: "current", reader: "with a model of its own", orgAIConfig: OWN_KEY },
  { which: "older", reader: "with a model of its own", orgAIConfig: OWN_KEY },
  { which: "current", reader: "without one", orgAIConfig: null },
] as const)(
  "the $which statement about a decision nobody cites is taken off for an organization $reader",
  async ({ orgAIConfig, which }) => {
    const opened = STATEMENTS[which]();
    await storeDecision(opened);
    await refresh(opened, { orgAIConfig });
    expect(await storedAnalysis()).toEqual(ANALYSIS);
  },
);

const NONE = {
  ...ANALYSIS,
  significance: {
    kind: "none",
    graphFingerprint: "any",
    generatedAt: WRITTEN_AT,
  },
} satisfies DecisionAnalysisV4;

test.each([
  { what: "no statement", opened: ANALYSIS },
  { what: "a stored none", opened: NONE },
])("an analysis with $what is left as stored", async ({ opened }) => {
  await storeDecision(opened);
  const { changes } = await changedRows(database, {
    act: async () => {
      await refresh(opened);
    },
  });
  expect(changes).toEqual({});
});

test("a server that writes no such layers leaves a statement alone and reads no citations", async () => {
  const opened = withStatement("old");
  await storeDecision(opened);
  await refresh(opened, {
    derivedAi: false,
    whileReading: async () => panic("No citations may be read"),
  });
  expect(await storedAnalysis()).toEqual(opened);
});

test("a statement written since the reader opened the decision is kept", async () => {
  const opened = withStatement("old");
  const newer = withStatement("newer");
  await storeDecision(opened);
  await refresh(opened, {
    whileReading: async () => {
      await database
        .update(caseLawDecisions)
        .set({ analysis: newer })
        .where(eq(caseLawDecisions.id, decisionId));
    },
  });
  expect(await storedAnalysis()).toEqual(newer);
});

test.each(["current", "older"] as const)(
  "a reader is not shown the %s statement about a decision nobody cites",
  async (which) => {
    const read = await readAnalysisSignificance(
      STATEMENTS[which](),
      decisionId,
      async () => await Promise.resolve(uncited()),
    );
    expect(read.analysis).toEqual(ANALYSIS);
  },
);

test("citations that cannot be read in time hide the statement and allow no refresh from it", async () => {
  let reads = 0;
  const read = await readAnalysisSignificance(
    withStatement("old"),
    decisionId,
    async () => {
      reads += 1;
      return await Promise.reject(
        new DOMException("Graph read timed out", "TimeoutError"),
      );
    },
  );
  expect(read.analysis).toEqual(ANALYSIS);
  expect(await read.readGraphFacts(decisionId)).toBeNull();
  expect(reads).toBe(1);
});

test("a stored none is shown as no statement and never counts as current", async () => {
  let reads = 0;
  const read = await readAnalysisSignificance(NONE, decisionId, async () => {
    reads += 1;
    return await Promise.resolve(uncited());
  });
  expect(read.analysis).toEqual(ANALYSIS);
  // Counted, because a read that fails is answered the same way.
  expect(reads).toBe(0);
  expect(
    isSignificanceCurrent({
      analysis: NONE,
      graphFingerprint: NONE.significance.graphFingerprint,
      promptVersion: SIGNIFICANCE_PROMPT_VERSION,
    }),
  ).toBe(false);
});
