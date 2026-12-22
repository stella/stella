import { createMockTextAdapter } from "@/api/dev/register-mock-ai";

import {
  installScriptedProvider,
  type ScriptedProviderTestState,
} from "./chat-scripted-provider";

export const captureTemplateModel = (
  testState: ScriptedProviderTestState,
  data: Record<string, unknown>,
) => {
  const prompts: string[] = [];
  const provider = installScriptedProvider({
    testState,
    textAdapterFactory: (model) => ({
      ...createMockTextAdapter(model),
      structuredOutput: async ({ chatOptions }) => {
        prompts.push(JSON.stringify(chatOptions.messages));
        return { data, rawText: JSON.stringify(data) };
      },
    }),
  });
  return { prompts, restore: provider.restore };
};
