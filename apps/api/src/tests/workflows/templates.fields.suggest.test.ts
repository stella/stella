import { Result } from "better-result";
import * as v from "valibot";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import suggest from "@/api/handlers/templates/fields/suggest";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { toSafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import {
  createTestHandlerContext,
  createTestOrgAISettingsGetter,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { withPrepareModel } from "@/api/tests/helpers/template-prepare-model";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

testWriteWorkflow(
  suggest,
  "suggestions cover only the text that was sent, after unreadable AI settings are refused",
  async (verify) => {
    const db = createScopedDbMock({
      select: () => ({
        from: () => ({ where: () => ({ limit: async () => [] }) }),
      }),
    });
    const unreadableDb: SafeDb = async <T>() =>
      await Promise.resolve(
        Result.err<T, SafeDbError>(new DatabaseError({ message: "Down" })),
      );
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
        // With no seat to read either, no computer may stand in.
        ...(!readable && {
          getOrgAISettings: readUnreadable,
          safeDb: unreadableDb,
        }),
        body: v.parse(suggest.config.body, {
          text,
          instructions: "Only the parties",
        }),
      });
    const { code, message, status } = storedAIConfigUnreadableError();
    await withPrepareModel(async (prompts) => {
      await verify({
        read: async () =>
          prompts.map((prompt) => ({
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
    });
  },
);
