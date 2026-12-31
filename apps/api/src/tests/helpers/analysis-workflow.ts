import { panic } from "better-result";
import { expect, spyOn } from "bun:test";
import { eq, sql } from "drizzle-orm";

import type { DocumentAst, ParagraphBlock } from "@stll/legal-ast/document-ast";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { resolveAnalysisInput } from "@/api/handlers/case-law/analysis/analysis-input";
import { buildDecisionAnalysis } from "@/api/handlers/case-law/analysis/analysis-output";
import * as significanceRun from "@/api/handlers/case-law/analysis/significance-run";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import * as analysisStore from "@/api/lib/case-law/analysis-store";
import { legacyTrustedUsaCourts } from "@/api/lib/case-law/decision-court-identity";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  type EntityWorkflow,
  withEntityWorkflow,
} from "@/api/tests/helpers/entity-workflow";

const paragraph = (anchorId: string, plainText: string): ParagraphBlock => ({
  id: anchorId,
  anchorId,
  type: "paragraph",
  plainText,
  inlines: [{ type: "text", text: plainText }],
});

const documentAst = {
  version: 1,
  source: { system: "test", documentId: "test", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [paragraph("b1", "Judgment"), paragraph("b2", "Appeal dismissed.")],
} satisfies DocumentAst;

const usaCourt =
  legacyTrustedUsaCourts().at(0) ?? panic("Expected a United States court");

/** Czech decisions participate in the citation graph. */
const TRACKED = {
  country: "CZE",
  language: "cs",
  court: "Nejvyšší soud",
  courtId: null,
} as const;
/** United States decisions are outside the citation graph. */
const UNTRACKED = {
  country: "USA",
  language: "en",
  court: usaCourt.name,
  courtId: usaCourt.courtId,
} as const;

type StoredAnalysis = (typeof caseLawDecisions.$inferSelect)["analysis"];

/** The document layers as saved, and what the analysis says of significance. */
const storedState = (stored: StoredAnalysis) => {
  if (stored === null || "status" in stored || stored.version !== 4) {
    return { layers: stored, significance: "absent" };
  }
  const { significance, ...layers } = stored;
  if (significance === undefined) {
    return { layers, significance: "absent" };
  }
  return {
    layers,
    significance: significance.kind === "none" ? "none" : "statement",
  };
};

const analysisWorkflow = async (
  { database, scopedDb, context }: EntityWorkflow,
  sourceId: SafeId<"caseLawSource">,
) => {
  expect(envBase.PUBLIC_LAW_DATABASE_URL).toBeUndefined();
  const privileges = await scopedDb(
    async (tx) =>
      await tx.execute(sql`SELECT current_user AS role,
      has_any_column_privilege(current_user, 'public.case_law_decision_aliases', 'SELECT') AS readable`),
  );
  expect([...privileges]).toEqual([{ role: "stella", readable: false }]);

  const insertDecision = async (
    origin: typeof TRACKED | typeof UNTRACKED,
    caseNumber: string,
  ) => {
    const id = createSafeId<"caseLawDecision">();
    await database.insert(caseLawDecisions).values({
      id,
      sourceId,
      caseNumber,
      documentAst,
      ...origin,
    });
    return id;
  };

  /** A decision whose stored analysis is finished and states no significance. */
  const insertAnalysed = async (
    origin: typeof TRACKED | typeof UNTRACKED,
    caseNumber: string,
  ) => {
    const id = await insertDecision(origin, caseNumber);
    const resolution = (
      await resolveAnalysisInput({ decisionId: id })
    ).unwrap();
    if (resolution.kind !== "resolved") {
      return panic(`Expected a resolvable decision, got ${resolution.kind}`);
    }
    const analysis = buildDecisionAnalysis({
      anchorIds: resolution.anchorIds,
      generatedAt: new Date("2026-09-01T12:00:00.000Z"),
      inputFingerprint: resolution.input.fingerprint,
      language: origin.language,
      model: "test-model",
      output: {
        headings: [],
        holding: [{ text: "The appeal is dismissed.", anchors: [] }],
        abstract: [{ text: "The court dismissed the appeal.", anchors: [] }],
        topics: [],
      },
    });
    await database
      .update(caseLawDecisions)
      .set({ analysis })
      .where(eq(caseLawDecisions.id, id));
    return { id, analysis };
  };

  const tracked = await insertAnalysed(TRACKED, "21 Cdo 1/2026");
  const untracked = await insertAnalysed(UNTRACKED, "No. 26-1");
  const unanalysed = await insertDecision(TRACKED, "21 Cdo 2/2026");

  return {
    tracked,
    untracked,
    unanalysed,
    context: (decisionId: SafeId<"caseLawDecision">) => ({
      ...context(
        new Request(
          `https://example.test/v1/case/decisions/${decisionId}/analysis`,
        ),
        "/v1/case/decisions/:decisionId/analysis",
      ),
      params: { decisionId },
      query: {},
    }),
    readStored: async () =>
      new Map(
        (
          await database
            .select({
              id: caseLawDecisions.id,
              analysis: caseLawDecisions.analysis,
            })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, sourceId))
        ).map(({ id, analysis }) => [id, storedState(analysis)]),
      ),
  };
};

type AnalysisWorkflow = Awaited<ReturnType<typeof analysisWorkflow>> & {
  /** How many significance refreshes started, once all of them have ended. */
  settledRefreshes: () => Promise<number>;
};

/**
 * Finished analyses of two decisions nobody cites, on a deployment that writes
 * derived layers. A refresh runs after the response, so reads wait for the
 * refreshes themselves and not for a time.
 */
export const withAnalysisWorkflow = async (
  databaseUrl: string,
  run: (fixture: AnalysisWorkflow) => Promise<void>,
) =>
  await withEntityWorkflow(databaseUrl, async (fixture) => {
    const sourceId = createSafeId<"caseLawSource">();
    const derivedAi = spyOn(
      analysisStore,
      "writesDerivedAnalyses",
    ).mockReturnValue(true);
    const refresh = spyOn(significanceRun, "refreshSignificance");
    const settledRefreshes = async () => {
      await Promise.all(refresh.mock.results.map(({ value }) => value));
      return refresh.mock.calls.length;
    };
    try {
      await fixture.database
        .insert(caseLawSources)
        .values(caseLawSourceRow({ id: sourceId, adapterKey: sourceId }));
      await run({
        ...(await analysisWorkflow(fixture, sourceId)),
        settledRefreshes,
      });
    } finally {
      await settledRefreshes();
      refresh.mockRestore();
      derivedAi.mockRestore();
      await fixture.database
        .delete(caseLawSources)
        .where(eq(caseLawSources.id, sourceId));
    }
  });
