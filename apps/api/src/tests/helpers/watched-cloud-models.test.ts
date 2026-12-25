import type { AnyTextAdapter } from "@tanstack/ai";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as v from "valibot";

import { createTestState } from "@stll/test-state";

import { createMockTextAdapter } from "@/api/dev/register-mock-ai";
import { env } from "@/api/env";
import { NO_ORGANIZATION_MODEL_DISPATCH } from "@/api/lib/rate-limit/model-dispatch-admission";
import {
  generateTanStackObjectForTask,
  generateTanStackTextForTask,
} from "@/api/lib/tanstack-ai-generate";
import {
  ADAPTER_METHODS,
  installWatchedCloudModels,
  watchedAdapter,
} from "@/api/tests/helpers/watched-cloud-models";

const testState = createTestState({ file: import.meta.path, config: env });

let cloud: ReturnType<typeof installWatchedCloudModels>;

beforeEach(() => {
  cloud = installWatchedCloudModels(testState);
});

afterEach(() => {
  cloud.restore();
});

const REQUEST = {
  admission: NO_ORGANIZATION_MODEL_DISPATCH,
  caching: { enabled: false, reason: "org-disabled" },
  dataClass: "customer",
  managedAIResidency: "eu",
  organizationId: null,
  userId: null,
  orgAIConfig: null,
  prompt: "Answer from the attached material.",
  task: "short-text",
  serviceTier: "standard",
  tenantWorkspaceIds: [],
} as const;

test("names the model a text request reaches", async () => {
  await generateTanStackTextForTask({
    ...REQUEST,
    finishPolicy: "require-complete",
  });
  expect(cloud.called).toHaveLength(1);
});

test("names the model a structured request reaches", async () => {
  await generateTanStackObjectForTask({
    ...REQUEST,
    outputSchema: v.strictObject({ summary: v.string() }),
  });
  expect(cloud.called).toHaveLength(1);
});

test("sees every method that sends a request, and no other", () => {
  let requests = 0;
  const adapter = watchedAdapter(
    {
      ...createMockTextAdapter("every-method"),
      // Each one answers nothing: only that it was called counts here.
      async *chatStream() {},
      structuredOutput: async () =>
        await Promise.resolve({ data: null, rawText: "" }),
      async *structuredOutputStream() {},
      compact: async () => await Promise.resolve([]),
      supportsCombinedToolsAndSchema: () => false,
      combinedStructuredOutputSource: () => "text",
      normalizeToolInput: () => null,
      normalizeStructuredOutput: () => null,
    } satisfies Required<Pick<AnyTextAdapter, keyof typeof ADAPTER_METHODS>>,
    () => {
      requests += 1;
    },
  );
  const seen = Object.keys(ADAPTER_METHODS).map((method) => {
    const before = requests;
    const called: unknown = Reflect.get(adapter, method);
    if (typeof called !== "function") {
      return [method, "missing"];
    }
    Reflect.apply(called, adapter, []);
    return [method, requests === before ? "local" : "request"];
  });
  expect(Object.fromEntries(seen)).toEqual(ADAPTER_METHODS);
});
