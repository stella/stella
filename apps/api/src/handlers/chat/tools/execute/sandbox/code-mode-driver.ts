import type {
  ExecutionResult,
  IsolateConfig,
  IsolateContext,
  IsolateDriver,
  ToolBinding,
} from "@tanstack/ai-code-mode";
import { Result } from "better-result";

import type { SandboxLimits } from "@/api/handlers/chat/tools/execute/sandbox/limits";
import { runSandbox } from "@/api/handlers/chat/tools/execute/sandbox/run-sandbox";
import { SANDBOX_READ_GLOBAL } from "@/api/handlers/chat/tools/execute/sandbox/run-sandbox-prelude";
import type {
  SandboxFunctionRegistry,
  SandboxNameGuide,
} from "@/api/handlers/chat/tools/execute/sandbox/script-process";
import { SandboxError } from "@/api/lib/errors/tagged-errors";

/**
 * A `@tanstack/ai-code-mode` `IsolateDriver` backed by Stella's own hardened
 * QuickJS sandbox (`runSandbox`). This is the seam the split-verdict called for:
 * chat adopts code-mode's generated type stubs, system prompt, and lazy-tool
 * discovery, while every execution still runs through `runSandbox`, so all four
 * Stella hardening layers survive unchanged and by construction:
 *
 * 1. per-execution host-call cap (`maxHostCalls`, default 50),
 * 2. per-execution return-size cap (`maxReturnBytes`, default 64 KiB),
 * 3. global + per-user concurrency admission (keyed on `concurrencyKey`),
 * 4. the `SandboxError` tagged-error taxonomy.
 *
 * The limits are owned here, not by the code-mode config: `IsolateConfig`'s
 * `timeout`/`memoryLimit` are deliberately NOT honored. code-mode has one
 * number for time, defaulted to 30_000ms and measured over the whole
 * execution; Stella splits that into `maxDurationMs` (10_000ms of the script's
 * own time, suspended while a host call is awaited) and `maxTotalDurationMs`
 * (a hard 120_000ms wall clock), so letting a single `timeout` flow through
 * would relax the script deadline and leave the total ceiling unset. The
 * driver's own `limits` (falling back to `DEFAULT_SANDBOX_LIMITS` inside
 * `runSandbox` when omitted) stay authoritative for every layer, and
 * `maxHostCalls`/`maxReturnBytes` have no code-mode equivalent at all, so they
 * are always the sandbox defaults.
 */
export type CreateStellaIsolateDriverProps = {
  /**
   * Concurrency-admission key. Chat passes the `userId`, so a single user's
   * runs go one at a time while the `chat-script` work pool bounds the process.
   */
  concurrencyKey: string;
  limits?: Partial<SandboxLimits> | undefined;
  /**
   * Builds, from the run's binding names, the guide that answers a script
   * calling something that is not one of them (see `SandboxNameGuide`).
   * Without it a script gets the bare ReferenceError.
   */
  nameGuide?:
    ((bindingNames: readonly string[]) => SandboxNameGuide) | undefined;
};

const buildRegistryFromBindings = (
  bindings: Record<string, ToolBinding>,
): SandboxFunctionRegistry =>
  Object.fromEntries(
    Object.entries(bindings).map(([name, binding]) => [
      name,
      {
        execute: async ({ input }) => await binding.execute(input),
      },
    ]),
  );

/**
 * Alias each `external_<tool>` binding as an in-scope local bound to Stella's
 * `read.<name>` bridge. code-mode's generated code and system prompt call bare
 * `external_*` globals; Stella's prelude only exposes the `read` proxy, so this
 * shim (prepended to the model's code, inside the same async IIFE the transpile
 * step wraps) closes the gap without touching the untouched `runSandbox`
 * prelude. The `read` proxy returns a bridge function for any string key, so
 * destructuring mints one wrapper per binding name.
 */
const buildBindingAliasPrelude = (
  bindings: Record<string, ToolBinding>,
): string => {
  const names = Object.keys(bindings);
  if (names.length === 0) {
    return "";
  }
  return `const { ${names.join(", ")} } = ${SANDBOX_READ_GLOBAL};`;
};

const toExecutionSuccess = <T>(
  value: unknown,
  logs: readonly string[],
): ExecutionResult<T> => ({
  success: true,
  value: validateSandboxOutput<T>(value),
  logs: [...logs],
});

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- T is imposed by the third-party IsolateDriver.execute<T> contract; runtime validation is JSON-shape only
const validateSandboxOutput = <T>(value: unknown): T => {
  if (!isJsonValue<T>(value)) {
    throw new SandboxError({
      reason: "non-serialisable-return",
      message: "Sandbox output must be JSON-compatible",
    });
  }
  return value;
};

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- carries the IsolateDriver's erased result type after JSON validation
const isJsonValue = <T>(value: unknown): value is T => {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  if (typeof value !== "object") {
    return false;
  }
  // Reject non-plain objects (RegExp, Map, Set, Date, class instances): their
  // own enumerable values are empty, so `every` would vacuously pass and the
  // value would later serialize to `{}` or be lost. Only plain and null-proto
  // objects are JSON-safe.
  const prototype = Reflect.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return false;
  }
  return Object.values(value).every(isJsonValue);
};

// oxlint-disable-next-line typescript/promise-function-async -- IsolateContext.dispose must return a promise, but a per-call isolate has nothing to tear down; `async` would only trip require-await
const disposeIsolate = (): Promise<void> => Promise.resolve();

export const createStellaIsolateDriver = ({
  concurrencyKey,
  limits,
  nameGuide,
}: CreateStellaIsolateDriverProps): IsolateDriver => ({
  // oxlint-disable-next-line typescript/promise-function-async -- returns a resolved context synchronously (a fresh isolate is created per execute() call, so there is no async setup); `async` would only trip require-await
  createContext: (config: IsolateConfig): Promise<IsolateContext> => {
    const registry = buildRegistryFromBindings(config.bindings);
    const aliasPrelude = buildBindingAliasPrelude(config.bindings);
    const guide = nameGuide?.(Object.keys(config.bindings));

    const execute = async <T>(
      code: string,
      options?: { signal?: AbortSignal },
    ): Promise<ExecutionResult<T>> => {
      const source = aliasPrelude === "" ? code : `${aliasPrelude}\n${code}`;
      const result = await runSandbox({
        signal: options?.signal,
        concurrencyKey,
        source,
        registry,
        nameGuide: guide,
        ...(limits === undefined ? {} : { limits }),
      });

      if (Result.isOk(result)) {
        return toExecutionSuccess<T>(result.value.value, result.value.logs);
      }

      // The SandboxError reason rides in `name`, so the tagged taxonomy
      // (timeout / host-call-limit / memory / return-too-large /
      // non-serialisable-return / forbidden-syntax / transpile / runtime /
      // not-a-script-function / busy / cancelled / unavailable)
      // survives code-mode's coarser `{ message, name }` error shape.
      // Console output captured before the failure rides the top-level
      // `logs` field: code-mode's execute_typescript output schema declares
      // it on the failure shape too and forwards it verbatim, so the model
      // keeps the partial progress a failed run already logged. Absent for
      // pre-execution failures (transpile, forbidden-syntax).
      const { logs } = result.error;
      return {
        success: false,
        error: { name: result.error.reason, message: result.error.message },
        ...(logs === undefined ? {} : { logs: [...logs] }),
      };
    };

    // A fresh isolate is created per `runSandbox` call, so there is nothing to
    // tear down between executions; `dispose` is a no-op the interface requires.
    return Promise.resolve({ execute, dispose: disposeIsolate });
  },
});
