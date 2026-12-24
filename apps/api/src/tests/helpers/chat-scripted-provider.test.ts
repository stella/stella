import { expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";

const testState = createTestState({ file: import.meta.path, config: env });

test("a provider restored late leaves the one installed after it in place", () => {
  const before = env.USE_MOCK_AI;
  const late = installScriptedProvider({ testState });
  // The end of a test puts its configuration back, whether it closed or not.
  testState.setConfig("USE_MOCK_AI", before);
  const current = installScriptedProvider({ testState });

  late.restore();
  expect(env.USE_MOCK_AI).toBe("force");

  current.restore();
  expect(env.USE_MOCK_AI).toBe(before);
});
