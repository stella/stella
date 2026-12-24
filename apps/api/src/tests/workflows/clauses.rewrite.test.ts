import { Result } from "better-result";
import * as v from "valibot";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import rewrite from "@/api/handlers/clauses/rewrite";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { toSafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { captureRewriteModel } from "@/api/tests/helpers/clause-rewrite-model";
import {
  createTestHandlerContext,
  createTestOrgAISettingsGetter,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

testWriteWorkflow(
  rewrite,
  "a rewrite changes only the prose it was given, after unreadable AI settings are refused",
  async (verify) => {
    const marker = { text: "{{#if renewal}}", isDirective: true };
    const kept = { text: "Notice is in writing." };
    const text = "The term is two years.";
    const model = captureRewriteModel([
      { index: 0, text: "Dropped marker" },
      { index: 1, text },
    ]);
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
    const request = (readable: boolean) =>
      createTestHandlerContext<Parameters<typeof rewrite.handler>[0]>({
        ...db,
        audit: NO_AUDIT,
        session: { activeOrganizationId: toSafeId<"organization">("org_test") },
        // With no seat to read either, no computer may stand in.
        ...(!readable && {
          getOrgAISettings: readUnreadable,
          safeDb: unreadableDb,
        }),
        body: v.parse(rewrite.config.body, {
          body: [marker, { text: "The term shall be two years." }, kept],
          instruction: "Use plain words",
          title: "Term",
        }),
      });
    const { code, message, status } = storedAIConfigUnreadableError();
    try {
      await verify({
        read: async () =>
          model.prompts.map((prompt) => ({
            marker: prompt.includes(marker.text),
            prose: prompt.includes("[1] The term shall be two years."),
            instruction: prompt.includes("Use plain words"),
          })),
        before: [],
        refused: request(false),
        refusal: {
          code: status,
          response: { code, message },
          fault,
        },
        retry: request(true),
        success: {
          body: [marker, { text, runs: [{ text }] }, kept],
          ranOn: { target: "cloud" },
        },
        after: [{ marker: false, prose: true, instruction: true }],
      });
    } finally {
      model.restore();
    }
  },
);
