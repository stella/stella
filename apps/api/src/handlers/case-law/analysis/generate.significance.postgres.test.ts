import { panic } from "better-result";
import { describe, test } from "bun:test";
import { deepStrictEqual } from "node:assert";

import { aiDisclosure } from "@stll/api-contract/ai-disclosure";

import generate from "@/api/handlers/case-law/analysis/generate";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import type { SafeId } from "@/api/lib/branded-types";
import { withAnalysisWorkflow } from "@/api/tests/helpers/analysis-workflow";
import {
  createTestHandlerContext,
  createTestOrgAISettingsGetter,
} from "@/api/tests/helpers/handler-context";
import { verifyWrite } from "@/api/tests/helpers/write-workflow";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("saved decision analysis on PostgreSQL", () => {
  test("opening a decision with no recorded citations preserves its document layers without asserting absence", async () => {
    const databaseUrl =
      process.env["DATABASE_URL"] || panic("Missing Postgres test database");
    await verifyWrite(generate, async (verify) => {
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
    });
  });
});
