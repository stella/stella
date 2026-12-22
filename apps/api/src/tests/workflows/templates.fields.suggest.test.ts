import * as v from "valibot";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import suggest from "@/api/handlers/templates/fields/suggest";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createTestHandlerContext,
  createTestOrgAISettingsGetter,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { capturePrepareModel } from "@/api/tests/helpers/template-prepare-model";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const testState = createTestState({ file: import.meta.path, config: env });

testWriteWorkflow(
  suggest,
  "suggestions cover only the text that was sent, after unreadable AI settings are refused",
  async (verify) => {
    const model = capturePrepareModel(testState);
    const db = createScopedDbMock({
      select: () => ({
        from: () => ({ where: () => ({ limit: async () => [] }) }),
      }),
    });
    const fault = { triggered: false };
    const unreadableSettings = createTestOrgAISettingsGetter({
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable,
    });
    const readUnreadable = async () => {
      fault.triggered = true;
      return await unreadableSettings();
    };
    const text = "Between Cedar Dock Partners and the firm";
    const input = (readable: boolean) =>
      createTestHandlerContext<Parameters<typeof suggest.handler>[0]>({
        ...db,
        audit: NO_AUDIT,
        session: { activeOrganizationId: toSafeId<"organization">("org_test") },
        ...(!readable && { getOrgAISettings: readUnreadable }),
        body: v.parse(suggest.config.body, {
          text,
          instructions: "Only the parties",
        }),
      });
    const { code, message, status } = storedAIConfigUnreadableError();
    try {
      await verify({
        read: async () =>
          model.prompts.map((prompt) => ({
            text: prompt.includes(text),
            instructions: prompt.includes("Only the parties"),
          })),
        before: [],
        refused: input(false),
        refusal: { code: status, response: { code, message }, fault },
        retry: input(true),
        success: {
          suggestions: [
            {
              literalText: "Cedar Dock Partners",
              fieldPath: "firm",
              inputType: undefined,
              label: undefined,
              hint: undefined,
              exampleValue: undefined,
              aiPrompt: undefined,
            },
          ],
          ranOn: { target: "cloud" },
        },
        after: [{ text: true, instructions: true }],
      });
    } finally {
      model.restore();
    }
  },
);
