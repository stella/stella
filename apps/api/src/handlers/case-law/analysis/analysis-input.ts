import { panic, Result, TaggedError } from "better-result";
/**
 * The exact input an analysis of one decision is computed over: the
 * decision row, the text as the reader sees it today, and the resolved
 * system prompt plus user message the fingerprint digests.
 *
 * The in-app run (`generate.ts`) resolves it here. The operator scripts
 * that hand the input to an external producer and fence its save
 * (`src/scripts/decision-analysis-input.ts`, `decision-analysis-save.ts`)
 * resolve it from their own row read through `analysisInputOf` and the
 * same prompt registry; if they resolved it differently, the fingerprint
 * they compare would not mean the same thing.
 */

import type { ScopedDb } from "@/api/db/safe-db-types";
import { corpusStorageMode, envBase } from "@/api/env-base";
import {
  devReparseEnabled,
  reparseForDev,
} from "@/api/handlers/case-law/decisions/dev-reparse";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import {
  type AnalysisInput,
  analysisInputOf,
} from "@/api/lib/case-law/analysis-prompt";
import {
  readDecisionAnalysis,
  readDecisionAnalysisAst,
  readDecisionAnalysisAstColumn,
} from "@/api/lib/case-law/decision-analysis";
import {
  DECISION_ROW_AST_VERSION_CHANGED,
  readCachedDecisionRowAst,
} from "@/api/lib/case-law/decision-row-ast-cache";
import { decisionTextShown } from "@/api/lib/case-law/decision-text-availability";
import { decisionPayloadKey } from "@/api/lib/case-law/decision-versioned-payload";
import {
  decisionIdOf,
  resolveDecisionIds,
} from "@/api/lib/case-law/public-subject";
import type { ResolvedDecisionId } from "@/api/lib/case-law/public-subject";
import { defineWindowedRead } from "@/api/lib/files/windowed-read-surface";
import { readCorpusTombstones } from "@/api/lib/legal-search/corpus-reads";

import { getSystemPrompt } from "./prompts/prompt-registry";

type DecisionAnalysisRow = NonNullable<
  Awaited<ReturnType<typeof readDecisionAnalysis>>
>;

const ANALYSIS_INPUT_VERSION_ATTEMPTS = 3;

class AnalysisInputVersionChangedError extends TaggedError(
  "AnalysisInputVersionChangedError",
)<{
  message: string;
  decisionId: SafeId<"caseLawDecision">;
  attempts: number;
}> {}

export type AnalysisInputResolution =
  | {
      kind: "resolved";
      decision: DecisionAnalysisRow;
      input: AnalysisInput;
      /** Anchor ids of the parse the input was built over, in reading order. */
      anchorIds: string[];
    }
  | { kind: "decision-not-found" }
  /** Only the decision's identity is served; no text reaches a model. */
  | { kind: "text-withdrawn" }
  | { kind: "unparseable-document" }
  /** No analysis prompt is written for the decision's language. */
  | { kind: "unsupported-language"; language: string };

type AnalysisInputResult = Result<
  AnalysisInputResolution,
  AnalysisInputVersionChangedError
>;

type AnalysisDecisionRead = {
  decisionId: ResolvedDecisionId;
  scopedDb: ScopedDb;
};

type AnalysisDecisionRequest = {
  /** The id as the request named it. */
  decisionId: SafeId<"caseLawDecision">;
  scopedDb: ScopedDb;
};

const readAnalysisDecision = async ({
  decisionId,
  scopedDb,
}: AnalysisDecisionRead) =>
  envBase.PUBLIC_LAW_DATABASE_URL === undefined
    ? await scopedDb(async (tx) => await readDecisionAnalysis(tx, decisionId))
    : await caseLawPublicReadDb(
        async (tx) => await readDecisionAnalysis(tx, decisionId),
      );

/**
 * The decision the requested id opens (`resolveDecisionIds`): an absorbed
 * row's id names the decision it went into, whose analysis is read, run and
 * stored. Read on the same connection the analysis read uses.
 */
export const resolveAnalysisDecisionId = async ({
  decisionId,
  scopedDb,
}: AnalysisDecisionRequest): Promise<ResolvedDecisionId> => {
  const resolve = async (tx: Pick<CaseLawPublicReadTransaction, "select">) =>
    (await resolveDecisionIds(tx, [decisionId])).get(decisionId)?.decisionId ??
    panic("Every named id resolves");
  return envBase.PUBLIC_LAW_DATABASE_URL === undefined
    ? await scopedDb(resolve)
    : await caseLawPublicReadDb(resolve);
};

/**
 * Whether the decision's text is shown now. The input was resolved before
 * the claim; a run asks again once it holds the claim, so a withdrawal that
 * committed in between sends no text to the model.
 */
export const analysisTextShownNow = async (
  read: AnalysisDecisionRead,
): Promise<boolean> => {
  const decision = await readAnalysisDecision(read);
  return decision !== undefined && decisionTextShown(decision);
};

export const resolveAnalysisInput = defineWindowedRead(
  "analysis-input",
  async ({
    decisionId: resolvedId,
    scopedDb,
  }: {
    decisionId: ResolvedDecisionId;
    scopedDb: ScopedDb;
  }): Promise<AnalysisInputResult> => {
    const decisionId = decisionIdOf(resolvedId);
    const resolveAttempt = async (
      attempt: number,
    ): Promise<AnalysisInputResult> => {
      const decision = await readAnalysisDecision({
        decisionId: resolvedId,
        scopedDb,
      });

      if (!decision) {
        return Result.ok({ kind: "decision-not-found" });
      }
      // Before the stored analysis is consulted: it was derived from the text.
      if (!decisionTextShown(decision)) {
        return Result.ok({ kind: "text-withdrawn" });
      }
      // Decided from the row alone, before the tree is read from storage.
      const systemPrompt = getSystemPrompt(decision.language);
      if (Result.isError(systemPrompt)) {
        return Result.ok({
          kind: "unsupported-language",
          language: systemPrompt.error.language,
        });
      }

      // The text the reader sees: in development that may be the tree's own
      // parse rather than the stored one, and the anchors must agree. Resolved
      // before the stored analysis is consulted, because whether that analysis
      // still applies is a property of this text.
      const reparsedOutcome =
        devReparseEnabled() && decision.source !== null
          ? await reparseForDev({
              adapterKey: decision.source.adapterKey,
              caseNumber: decision.caseNumber,
              court: decision.court,
              decisionDate: decision.decisionDate,
              decisionType: decision.decisionType,
              documentUrl: decision.documentUrl,
              ecli: decision.ecli,
              id: decisionId,
              metadata: decision.metadata,
            })
          : ({ status: "not-applicable" } as const);
      const versionState = { changed: false };
      const ast =
        (reparsedOutcome.status === "reparsed" ? reparsedOutcome.ast : null) ??
        (await readDecisionAnalysisAst(
          { ...decision, documentAst: null },
          {
            storageMode: corpusStorageMode(),
            readTombstones: readCorpusTombstones,
            readPgAst: async () =>
              await readCachedDecisionRowAst({
                documentId: decision.id,
                key: decisionPayloadKey(decision),
                onVersionChanged: () => {
                  versionState.changed = true;
                },
                read: async () => {
                  const result =
                    envBase.PUBLIC_LAW_DATABASE_URL === undefined
                      ? await scopedDb(
                          async (tx) =>
                            await readDecisionAnalysisAstColumn(tx, {
                              decisionId,
                              versionTimestamp: decision.versionTimestamp,
                              contentHash: decision.contentHash,
                              astS3Key: decision.astS3Key,
                            }),
                        )
                      : await caseLawPublicReadDb(
                          async (tx) =>
                            await readDecisionAnalysisAstColumn(tx, {
                              decisionId,
                              versionTimestamp: decision.versionTimestamp,
                              contentHash: decision.contentHash,
                              astS3Key: decision.astS3Key,
                            }),
                        );
                  if (result.kind === "version-changed") {
                    return DECISION_ROW_AST_VERSION_CHANGED;
                  }
                  return result.value;
                },
              }),
          },
        ));
      if (versionState.changed) {
        if (attempt < ANALYSIS_INPUT_VERSION_ATTEMPTS) {
          return await resolveAttempt(attempt + 1);
        }
        return Result.err(
          new AnalysisInputVersionChangedError({
            message: `Decision changed during analysis input resolution after ${String(attempt)} attempts`,
            decisionId,
            attempts: attempt,
          }),
        );
      }
      if (ast === null) {
        return Result.ok({ kind: "unparseable-document" });
      }

      return Result.ok({
        kind: "resolved",
        decision,
        anchorIds: ast.blocks.map((block) => block.anchorId),
        input: analysisInputOf({
          blocks: ast.blocks,
          decision,
          systemPrompt: systemPrompt.value,
        }),
      });
    };
    return await resolveAttempt(1);
  },
);
