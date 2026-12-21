import { Result } from "better-result";
import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { deepStrictEqual, notStrictEqual, ok, strictEqual } from "node:assert";
import * as v from "valibot";

import {
  ACTION_ADMISSION_CODES,
  ACTION_ADMISSION_REFUSALS,
} from "@stll/api-contract/action-admission";
import { aiDisclosure } from "@stll/api-contract/ai-disclosure";
import {
  type AnalysisGenerating,
  isAnalysisGenerating,
} from "@stll/legal-ast/analysis";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { sha256Hex } from "@stll/sha256/bun";

import { caseLawDecisions } from "@/api/db/schema";
import generate from "@/api/handlers/case-law/analysis/generate";
import { getSystemPrompt } from "@/api/handlers/case-law/analysis/prompts/prompt-registry";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import type { SafeId } from "@/api/lib/branded-types";
import * as store from "@/api/lib/case-law/analysis-store";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import * as admission from "@/api/lib/rate-limit/model-action-admission";
import { withAnalysisWorkflow } from "@/api/tests/helpers/analysis-workflow";
import {
  createTestHandlerContext,
  createTestOrgAISettingsGetter,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { withLegalMatterLinks } from "@/api/tests/helpers/legal-matter-links";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { wireOrgAIConfig } from "@/api/tests/helpers/provider-wire-contract";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  generate,
  "after a busy refusal a reader starts one analysis for the selected decision and polling preserves its claim",
  async (verify, databaseUrl) => {
    await withLegalMatterLinks(
      databaseUrl,
      async ({ db, decision, second, scopedDb, organizationId, userId }) => {
        const decisionId = decision.id;
        const judgment = (text: string) =>
          ({
            version: 1,
            source: {
              system: "cz-ns",
              documentId: decisionId,
              webUrl: "",
              printUrl: "",
            },
            metadata: {
              caseNumber: decision.caseNumber,
              court: decision.court,
              ecli: null,
              decisionDate: null,
              decisionType: null,
              keywords: [],
              statutes: [],
            },
            blocks: [
              {
                type: "paragraph",
                id: "b1",
                anchorId: "b1",
                plainText: text,
                inlines: [{ type: "text", text }],
              },
            ],
          }) satisfies DocumentAst;
        const documentAst = judgment("Dovolání se zamítá.");
        const [paragraph] = documentAst.blocks;
        ok(paragraph);
        const expectedInput = [
          getSystemPrompt(decision.language).unwrap(),
          `Court: ${decision.court}`,
          `Country: ${decision.country}`,
          "Type: unknown",
          "",
          `[${paragraph.anchorId}] ${paragraph.plainText}`,
        ].join("\n");
        await db
          .update(caseLawDecisions)
          .set({ documentAst })
          .where(eq(caseLawDecisions.id, decisionId));
        const input = () =>
          createTestHandlerContext<Parameters<typeof generate.handler>[0]>({
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            safeDb: NO_DB,
            scopedDb,
            audit: NO_AUDIT,
            params: v.parse(generate.config.params, { decisionId }),
            query: {},
            orgAIConfig: wireOrgAIConfig({
              provider: "openai",
              apiKey: "fixture",
              chatModel: "gpt-5.4-mini",
            }),
          });
        const code = ACTION_ADMISSION_CODES.concurrencyBusy;
        const { status, ...refusal } = ACTION_ADMISSION_REFUSALS[code];
        const enabled = spyOn(store, "writesDerivedAnalyses").mockReturnValue(
          true,
        );
        // Pause before model dispatch. The real claim must already be visible to a second reader.
        let starts = 0;
        const starter = spyOn(admission, "createDetachedModelActionStarter")
          .mockReturnValueOnce(async () =>
            Result.err(
              new ActionAdmissionError({
                reason: "busy",
                message: refusal.message,
              }),
            ),
          )
          .mockReturnValue(async ({ start }) => {
            starts++;
            return Result.ok(
              await start({
                admission: testModelAdmission(
                  organizationId,
                  "case-law.analysis",
                ),
                signal: new AbortController().signal,
              }),
            );
          });
        try {
          const claims: AnalysisGenerating[] = [];
          const read = async () => {
            const rows = await db
              .select({
                id: caseLawDecisions.id,
                analysis: caseLawDecisions.analysis,
              })
              .from(caseLawDecisions)
              .where(eq(caseLawDecisions.sourceId, decision.sourceId));
            const claim = rows.find((row) => row.id === decisionId)?.analysis;
            if (isAnalysisGenerating(claim)) {
              claims.push(claim);
            }
            return {
              starts,
              rows: new Set(
                rows.map(({ id, analysis }) => ({
                  id,
                  analysis: isAnalysisGenerating(analysis)
                    ? {
                        status: analysis.status,
                      }
                    : analysis,
                })),
              ),
            };
          };
          const neighbor = { id: second.id, analysis: null };
          await verify({
            read,
            before: {
              starts: 0,
              rows: new Set([neighbor, { id: decisionId, analysis: null }]),
            },
            refused: input(),
            refusal: { code: status, response: { code, ...refusal } },
            retry: input,
            replay: "same-success",
            success: { status: "generating" },
            after: {
              starts: 1,
              rows: new Set([
                neighbor,
                {
                  id: decisionId,
                  analysis: { status: "generating" },
                },
              ]),
            },
          });
          const [first, poll] = claims;
          ok(first && poll);
          strictEqual(
            first.inputFingerprint,
            sha256Hex(expectedInput),
            "initial claim must fingerprint the prompt, decision metadata and anchored judgment",
          );
          strictEqual(
            poll.runId,
            first.runId,
            "poll replaced the active claim",
          );
          strictEqual(poll.inputFingerprint, first.inputFingerprint);
          await db
            .update(caseLawDecisions)
            .set({
              documentAst: judgment("Dovolání se odmítá."),
              updatedAt: new Date("2099-01-01T00:00:00Z"),
            })
            .where(eq(caseLawDecisions.id, decisionId));
          deepStrictEqual(await generate.handler(input()), {
            status: "generating",
          });
          const [changed] = await db
            .select({ analysis: caseLawDecisions.analysis })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, decisionId));
          ok(changed && isAnalysisGenerating(changed.analysis));
          notStrictEqual(
            changed.analysis.inputFingerprint,
            first.inputFingerprint,
            "changed decision text retained the previous fingerprint",
          );
          notStrictEqual(changed.analysis.runId, first.runId);
          strictEqual(starts, 2);
        } finally {
          starter.mockRestore();
          enabled.mockRestore();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);

testPostgresWriteWorkflow(
  generate,
  "opening a decision with no recorded citations preserves its document layers without asserting absence",
  async (verify, databaseUrl) => {
    await withAnalysisWorkflow(
      databaseUrl,
      async ({
        context,
        readStored,
        settledRefreshes,
        tracked,
        untracked,
        unanalysed,
      }) => {
        const fault = { triggered: false };
        const unreadable = createTestOrgAISettingsGetter({
          orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable,
        });
        const open = (decisionId: SafeId<"caseLawDecision">) =>
          createTestHandlerContext<Parameters<typeof generate.handler>[0]>({
            ...context(decisionId),
          });
        const read = async () => ({
          refreshes: await settledRefreshes(),
          stored: await readStored(),
        });
        const unread = [
          [
            untracked.id,
            { layers: untracked.analysis, significance: "absent" },
          ],
          [unanalysed, { layers: null, significance: "absent" }],
        ] as const;
        const { code, message } = storedAIConfigUnreadableError();
        await verify({
          read,
          before: {
            refreshes: 0,
            stored: new Map<string, unknown>([
              [
                tracked.id,
                { layers: tracked.analysis, significance: "absent" },
              ],
              ...unread,
            ]),
          },
          refused: {
            ...open(unanalysed),
            getOrgAISettings: async () => {
              fault.triggered = true;
              return await unreadable();
            },
          },
          refusal: { code: 503, response: { code, message }, fault },
          retry: open(tracked.id),
          success: {
            status: "done",
            analysis: tracked.analysis,
            aiDisclosure: aiDisclosure("caseLaw"),
          },
          after: {
            refreshes: 1,
            stored: new Map<string, unknown>([
              [
                tracked.id,
                { layers: tracked.analysis, significance: "absent" },
              ],
              ...unread,
            ]),
          },
        });
        // The refresh runs here too, and leaves the stored analysis as it was.
        const saved = await read();
        await generate.handler(open(untracked.id));
        deepStrictEqual(await read(), { ...saved, refreshes: 2 });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
