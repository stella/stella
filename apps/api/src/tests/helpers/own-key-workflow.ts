import { panic } from "better-result";
import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";

import { withTestConfig } from "@stll/test-state";

import {
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  organizationSettings,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { encryptAIConfig } from "@/api/lib/ai-config-crypto";
import type { SafeId } from "@/api/lib/branded-types";
import { isRecord } from "@/api/lib/type-guards";
import { generateBatch } from "@/api/lib/workflow/generate-batch";
import * as batchGenerator from "@/api/lib/workflow/generate-batch-provider";
import {
  wireChatModel,
  wireOrgAIConfig,
} from "@/api/tests/helpers/provider-wire-contract";
import { captureTemplateModel } from "@/api/tests/helpers/template-model";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type OwnKeyOptions = {
  db: TestDatabase;
  organizationId: SafeId<"organization">;
  /** The model's answer to every column it is asked for. */
  answer: string;
};

/**
 * An organization that brings its own AI key and has not saved one yet;
 * `saveKey` stores it encrypted, the way out of the refusal.
 */
export const withOwnKeyOrganization = async (
  { db, organizationId, answer }: OwnKeyOptions,
  run: (workflow: {
    prompts: readonly string[];
    saveKey: () => Promise<void>;
  }) => Promise<void>,
) =>
  await withTestConfig(env, async (testState) => {
    testState.setConfig("FEATURE_ORG_ACCESS_STATE", true);
    const state = ORGANIZATION_ACCESS_STATE.selfManagedKeys;
    await db
      .insert(organizationAccessStates)
      .values({ organizationId, state })
      .onConflictDoUpdate({
        target: organizationAccessStates.organizationId,
        set: { state },
      });
    const model = captureTemplateModel(testState, (outputSchema) => {
      if (!isRecord(outputSchema) || !isRecord(outputSchema["properties"])) {
        return panic("Expected one answer per column");
      }
      return Object.fromEntries(
        Object.keys(outputSchema["properties"]).map((id) => [
          id,
          { answer, justification: [] },
        ]),
      );
    });
    // Local mocks replace the whole generator; here only the model is scripted.
    const generator = spyOn(
      batchGenerator,
      "getBatchGenerator",
    ).mockReturnValue(generateBatch);
    try {
      await run({
        prompts: model.prompts,
        saveKey: async () => {
          const { ciphertext, iv } = await encryptAIConfig(
            organizationId,
            wireOrgAIConfig({
              provider: "google",
              apiKey: "own-key",
              chatModel: wireChatModel("google"),
            }),
          );
          await db
            .update(organizationSettings)
            .set({ aiConfigEncrypted: ciphertext, aiConfigIv: iv })
            .where(eq(organizationSettings.organizationId, organizationId));
        },
      });
    } finally {
      generator.mockRestore();
      model.restore();
    }
  });
