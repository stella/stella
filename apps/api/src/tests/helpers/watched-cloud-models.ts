import type { AnyTextAdapter } from "@tanstack/ai";

import { createMockTextAdapter } from "@/api/dev/register-mock-ai";
import {
  installScriptedProvider,
  type ScriptedProviderTestState,
} from "@/api/tests/helpers/chat-scripted-provider";

type IsMethod<Member> = unknown extends Member
  ? false // `any`, which the adapter's type gives its plain values.
  : NonNullable<Member> extends (...args: never[]) => unknown
    ? true
    : false;

type AdapterMethod = {
  [Key in keyof AnyTextAdapter]-?: IsMethod<AnyTextAdapter[Key]> extends true
    ? Key
    : never;
}[keyof AnyTextAdapter];

/** Every method of an adapter: does it send the model a request? */
export const ADAPTER_METHODS = {
  chatStream: "request",
  structuredOutput: "request",
  structuredOutputStream: "request",
  compact: "request",
  supportsCombinedToolsAndSchema: "local",
  combinedStructuredOutputSource: "local",
  normalizeToolInput: "local",
  normalizeStructuredOutput: "local",
} as const satisfies Record<AdapterMethod, "local" | "request">;

const REQUESTS: ReadonlySet<PropertyKey> = new Set(
  Object.entries(ADAPTER_METHODS).flatMap(([method, kind]) =>
    kind === "request" ? [method] : [],
  ),
);

/** `adapter`, calling `onRequest` whenever it is about to send a request. */
export const watchedAdapter = (
  adapter: AnyTextAdapter,
  onRequest: () => void,
): AnyTextAdapter =>
  new Proxy(adapter, {
    get: (watched, key) => {
      const value: unknown = Reflect.get(watched, key, watched);
      if (typeof value !== "function" || !REQUESTS.has(key)) {
        return value;
      }
      return (...request: unknown[]): unknown => {
        onRequest();
        return Reflect.apply(value, watched, request);
      };
    },
  });

/** Serves the deployment's own models, and names each one a request reaches. */
export const installWatchedCloudModels = (
  testState: ScriptedProviderTestState,
) => {
  const called: string[] = [];
  const { restore } = installScriptedProvider({
    testState,
    textAdapterFactory: (modelId) =>
      watchedAdapter(createMockTextAdapter(modelId), () => {
        called.push(modelId);
      }),
  });
  return { called, restore };
};
