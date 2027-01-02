import { Result } from "better-result";
import { expect, test } from "bun:test";
import * as v from "valibot";

import { readFailureBrand } from "@stll/errors";

import { safeDbFromScoped } from "@/api/db/safe-db";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import type { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";
import {
  DICTATING_ORGANIZATION_ID,
  DICTATING_USER_ID,
} from "@/api/tests/helpers/desktop-dictation-endpoint";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import { generateDictationAnswer } from "./model-endpoint";

test("an answer the caller does not accept is graded as invalid model output", async () => {
  const { scopedDb } = createScopedDbMock({});
  const result = await generateDictationAnswer({
    caller: {
      organizationId: DICTATING_ORGANIZATION_ID,
      userId: DICTATING_USER_ID,
      safeDb: safeDbFromScoped(scopedDb),
      orgAIConfig: null,
      managedAIResidency: "eu",
      promptCachingEnabled: false,
    },
    modelAdmission: asTestRaw<ModelDispatchAdmission>({}),
    actionSignal: new AbortController().signal,
    feature: "dictation.cleanup",
    failureName: "Dictation cleanup",
    task: "short-text",
    deadlineMs: 1000,
    outputTokenBudget: 100,
    system: "system",
    prompt: "prompt",
    outputSchema: v.strictObject({ text: v.string() }),
    accept: () => Result.err("too-long"),
    generateObjectForTask: asTestRaw<typeof generateTanStackObjectForTask>(
      async () => await Promise.resolve({ text: "answer" }),
    ),
  });

  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error.status).toBe(502);
    expect(readFailureBrand(result.error)).toEqual({
      reason: "model_output_invalid",
      source: "instance",
    });
  }
});
