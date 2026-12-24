import { createMockTextAdapter } from "@/api/dev/register-mock-ai";
import {
  installScriptedProvider,
  type ScriptedProviderTestState,
} from "@/api/tests/helpers/chat-scripted-provider";

/** Serves the deployment's own models, and names each one a request reaches. */
export const installWatchedCloudModels = (
  testState: ScriptedProviderTestState,
) => {
  const called: string[] = [];
  const { restore } = installScriptedProvider({
    testState,
    textAdapterFactory: (modelId) => {
      const adapter = createMockTextAdapter(modelId);
      return {
        ...adapter,
        async *chatStream(options) {
          called.push(modelId);
          yield* adapter.chatStream(options);
        },
      };
    },
  });
  return { called, restore };
};
