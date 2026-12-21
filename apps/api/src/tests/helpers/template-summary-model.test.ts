import { resolveDebugOption } from "@tanstack/ai/adapter-internals";
import { panic } from "better-result";
import { expect, spyOn, test } from "bun:test";
import { rejects } from "node:assert";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import {
  createTanStackTextAdapterFactory,
  isMockTextAdapter,
} from "@/api/lib/tanstack-ai-models";
import * as storage from "@/api/tests/helpers/fake-s3";
import { wireChatModel } from "@/api/tests/helpers/provider-wire-contract";
import { captureTemplateModel } from "@/api/tests/helpers/template-model";
import { withSummaryModel } from "@/api/tests/helpers/template-summary-model";

const state = createTestState({ file: import.meta.path, config: env });

test("a failed template store startup restores the previous scripted adapter", async () => {
  const original = { summary: "Notice period extended" };
  const previous = captureTemplateModel(state, original);
  try {
    const start = spyOn(storage, "startFakeS3").mockImplementation(() =>
      panic("Store unavailable"),
    );
    try {
      await rejects(
        withSummaryModel("Lease renewed", async () => panic("Unexpected run")),
        /Store unavailable/u,
      );
    } finally {
      start.mockRestore();
    }
    expect(env.USE_MOCK_AI).toBe("force");
    const model = wireChatModel("openai");
    const adapter = createTanStackTextAdapterFactory({
      provider: "openai",
      dataClass: "customer",
      apiKey: "scripted-test",
    })(model);
    expect(isMockTextAdapter(adapter)).toBe(true);
    const answer = await adapter.structuredOutput({
      chatOptions: {
        model,
        messages: [{ role: "user", content: "Summarize the amendment." }],
        threadId: "template-summary-cleanup",
        logger: resolveDebugOption(false),
      },
      outputSchema: {
        type: "object",
        properties: { summary: { type: "string" } },
      },
    });
    expect(answer.data).toEqual(original);
  } finally {
    previous.restore();
  }
});
