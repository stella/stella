import { describe, expect, test } from "bun:test";

import { createTestState, withTestConfig } from "@stll/test-state";

import { createMockTextAdapter } from "@/api/dev/register-mock-ai";
import { env } from "@/api/env";
import { createTanStackTextAdapterFactory } from "@/api/lib/tanstack-ai-models";
import {
  installScriptedProvider,
  type ScriptedProviderTestState,
} from "@/api/tests/helpers/chat-scripted-provider";
import { wireChatModel } from "@/api/tests/helpers/provider-wire-contract";

const configured = env.USE_MOCK_AI;
const testState = createTestState({ file: import.meta.path, config: env });

const asked: string[] = [];
const install = (name: string, state: ScriptedProviderTestState = testState) =>
  installScriptedProvider({
    testState: state,
    textAdapterFactory: (modelId) => {
      asked.push(name);
      return createMockTextAdapter(modelId);
    },
  });

/** An installation whose test ended without restoring it. */
const leftBehind = async () =>
  await withTestConfig(env, async (ended) => install("left behind", ended));

/** The installation a model call would reach if the flag were still on. */
const servedBy = (): string | undefined => {
  testState.setConfig("USE_MOCK_AI", "force");
  asked.length = 0;
  createTanStackTextAdapterFactory({
    provider: "openai",
    dataClass: "customer",
    apiKey: "scripted-test",
  })(wireChatModel("openai"));
  return asked.at(-1);
};

describe("a provider its test left behind", () => {
  test("restored late, leaves the one installed after it in place", async () => {
    const late = await leftBehind();
    const current = install("current");

    late.restore();

    expect(env.USE_MOCK_AI).toBe("force");
    expect(servedBy()).toBe("current");
    current.restore();
  });

  test("does not serve again once the one after it is restored", async () => {
    testState.setConfig("USE_MOCK_AI", true);
    const late = await leftBehind();
    const current = install("current");

    late.restore();
    current.restore();

    expect(env.USE_MOCK_AI).toBe(true);
    expect(servedBy()).toBeUndefined();
  });

  test("restored later still, leaves the flag of that test alone", async () => {
    testState.setConfig("USE_MOCK_AI", true);
    const late = await leftBehind();
    install("current").restore();
    testState.setConfig("USE_MOCK_AI", false);

    late.restore();

    expect(env.USE_MOCK_AI).toBe(false);
  });
});

describe("a provider whose run outlives its test", () => {
  const ended = Promise.withResolvers<undefined>();
  let outliving: Promise<void> = Promise.resolve();

  test("serves as long as the test runs", () => {
    outliving = withTestConfig(env, async (scope) => {
      const provider = install("outliving", scope);
      await ended.promise;
      provider.restore();
    });

    expect(env.USE_MOCK_AI).toBe("force");
  });

  test("leaves the next test neither its flag nor itself", async () => {
    expect(env.USE_MOCK_AI).toBe(configured);
    expect(servedBy()).toBeUndefined();
    testState.setConfig("USE_MOCK_AI", true);

    ended.resolve(undefined);
    await outliving;

    expect(env.USE_MOCK_AI).toBe(true);
  });
});

test("providers restored in the order they were installed leave none", () => {
  testState.setConfig("USE_MOCK_AI", true);
  const first = install("first");
  const second = install("second");

  first.restore();
  expect(servedBy()).toBe("second");

  second.restore();
  expect(env.USE_MOCK_AI).toBe(true);
  expect(servedBy()).toBeUndefined();
});
