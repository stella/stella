import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";

import { isActionAdmissionCode } from "@stll/api-contract/action-admission";
import { aiErrorKindFromMessage } from "@stll/api-contract/ai-errors";
import { chatLocalRunFailedHarnessOf } from "@stll/api-contract/chat-run-target";
import type { ChatLocalRunHarness } from "@stll/api-contract/chat-run-target";
import type { ProviderDiagnostic } from "@stll/api-contract/provider-setup";
import type { HandlerExceptionScope } from "@stll/errors";

import { getAnalytics } from "@/lib/analytics/provider";
import { APIError } from "@/lib/errors/api";
import { parseProviderDiagnostic } from "@/lib/errors/provider-diagnostic";

import { localRunLimitResetsAtOf } from "./chat-local-run-limit";

type ObserveChatProviderDiagnosticOptions = {
  scope: HandlerExceptionScope;
  onDiagnostic: (diagnostic: ProviderDiagnostic) => void;
  /** When the usage limit of the harness that ran a local turn resets. */
  onLocalRunLimit: (resetsAt: string) => void;
  /** The harness that ran a local turn stopped over its permissions. */
  onLocalRunHarness: (harness: ChatLocalRunHarness) => void;
};

/**
 * Whether a run error carries a failure the server already named: a provider
 * state or a refusal, which the page shows. `unknown` names nothing, and a
 * failed response keeps its own status and code, so both stay reportable. An
 * error without a code did not come from a run, whatever its message says.
 */
export const isClassifiedRunError = (error: Error): boolean => {
  if (APIError.is(error) || !("code" in error)) {
    return false;
  }
  const kind = aiErrorKindFromMessage(error.message);
  return (
    isActionAdmissionCode(error.code) ||
    (kind !== undefined && kind !== "unknown")
  );
};

/**
 * The SDK reduces RUN_ERROR to Error(message); retain Stella's validated
 * envelope, a local run's limit reset and its harness before yielding.
 * @yields Every original stream event, unchanged.
 */
export const observeChatProviderDiagnostic = async function* (
  source: AsyncIterable<StreamChunk>,
  {
    scope,
    onDiagnostic,
    onLocalRunLimit,
    onLocalRunHarness,
  }: ObserveChatProviderDiagnosticOptions,
): AsyncIterable<StreamChunk> {
  for await (const chunk of source) {
    if (chunk.type === EventType.RUN_ERROR) {
      const resetsAt = localRunLimitResetsAtOf(chunk.metadata);
      if (resetsAt !== null) {
        onLocalRunLimit(resetsAt);
      }
      const harness = chatLocalRunFailedHarnessOf(chunk.metadata);
      if (harness !== null) {
        onLocalRunHarness(harness);
      }
      const diagnostic: unknown = chunk.metadata?.["providerDiagnostic"];
      if (diagnostic !== undefined) {
        const parsed = parseProviderDiagnostic(diagnostic);
        if (parsed.isOk()) {
          onDiagnostic(parsed.value);
        } else {
          // The run already failed and says so; only its setup guidance is
          // missing, which a malformed envelope must not invent.
          getAnalytics().captureError(parsed.error, {
            fingerprintKey: "observeChatProviderDiagnostic:failure",
            scope,
          });
        }
      }
    }
    yield chunk;
  }
};
