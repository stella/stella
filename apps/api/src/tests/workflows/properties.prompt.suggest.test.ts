import { eq } from "drizzle-orm";
import * as v from "valibot";

import { properties } from "@/api/db/schema";
import suggest from "@/api/handlers/properties/prompt/suggest";
import {
  NO_COMPUTER_REFUSAL,
  RAN_ON_COMPUTER,
  withComputerAction,
} from "@/api/tests/helpers/ai-action-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  suggest,
  "once a computer is connected it drafts the column's prompt, and the matter's columns stay as they were",
  async (verify, fixture) => {
    const { ids, testDb } = fixture;
    const prompt = "State the notice period of the lease in days.";
    await withComputerAction(
      { fixture, actionKind: "properties.suggest-prompt", answer: prompt },
      async ({ asked, cloudCalls, context, openDesktop }) => {
        const request = () =>
          createTestHandlerContext<Parameters<typeof suggest.handler>[0]>({
            ...context,
            request: new Request("http://localhost/prompt/suggest", {
              headers: { "Accept-Language": "cs" },
            }),
            body: v.parse(suggest.config.body, {
              name: "Notice period",
              contentType: "int",
              currentPrompt: "Find the notice.",
              instruction: "Ask for days",
            }),
          });
        const columns = new Set([
          { id: ids.propertyA1, name: "Prop A1" },
          { id: ids.propertyA1dep, name: "Dep A1" },
          { id: ids.filePropertyA1, name: "File A1" },
        ]);
        await verify({
          read: async () => ({
            asked: asked().map((message) => ({
              name: message.includes("Column name: Notice period"),
              type: message.includes("Result type: int"),
              draft: message.includes("Find the notice."),
              interfaceLanguage: message.includes("write in Czech"),
              instruction: message.includes(
                "Requested adjustment: Ask for days",
              ),
            })),
            cloudCalls,
            columns: new Set(
              await testDb
                .select({ id: properties.id, name: properties.name })
                .from(properties)
                .where(eq(properties.workspaceId, ids.wsA1)),
            ),
          }),
          before: { asked: [], cloudCalls: [], columns },
          refused: request(),
          refusal: NO_COMPUTER_REFUSAL,
          recover: openDesktop,
          retry: request(),
          success: { prompt, ranOn: RAN_ON_COMPUTER },
          after: {
            asked: [
              {
                name: true,
                type: true,
                draft: true,
                interfaceLanguage: true,
                instruction: true,
              },
            ],
            cloudCalls: [],
            columns,
          },
        });
      },
    );
  },
);
