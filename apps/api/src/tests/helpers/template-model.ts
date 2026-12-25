import { withTestConfig } from "@stll/test-state";

import { createMockTextAdapter } from "@/api/dev/register-mock-ai";
import { env } from "@/api/env";

import {
  installScriptedProvider,
  type ScriptedProviderTestState,
} from "./chat-scripted-provider";

export const captureTemplateModel = (
  testState: ScriptedProviderTestState,
  /** The answer, or how to build one for the schema a request carries. */
  answer:
    | Record<string, unknown>
    | ((outputSchema: unknown) => Record<string, unknown>),
) => {
  const prompts: string[] = [];
  const provider = installScriptedProvider({
    testState,
    textAdapterFactory: (model) => ({
      ...createMockTextAdapter(model),
      structuredOutput: async ({ chatOptions, outputSchema }) => {
        prompts.push(JSON.stringify(chatOptions.messages));
        const data =
          typeof answer === "function" ? answer(outputSchema) : answer;
        return { data, rawText: JSON.stringify(data) };
      },
    }),
  });
  return { prompts, restore: provider.restore };
};

/** Answers every template model call of `run` with `data`. */
export const withTemplateModel = async (
  data: Record<string, unknown>,
  run: (prompts: readonly string[]) => Promise<void>,
) =>
  await withTestConfig(env, async (testState) => {
    const model = captureTemplateModel(testState, data);
    try {
      await run(model.prompts);
    } finally {
      model.restore();
    }
  });
