import { TaggedError } from "better-result";

import { CHAT_LOCAL_RUN_HARNESSES } from "@stll/api-contract/chat-run-target";
import type { ChatLocalRunHarness } from "@stll/api-contract/chat-run-target";

/**
 * A turn on the member's computer that could not start with its permissions,
 * with the harness it was for. The message stays the failure's kind, so the chat names
 * the failure as it would without the harness.
 */
class LocalRunPermissionsError extends TaggedError("LocalRunPermissionsError")<{
  message: string;
  harness: ChatLocalRunHarness;
  cause: Error;
}> {}

export const localRunHarnessFromThrown = (
  error: unknown,
): ChatLocalRunHarness | null => {
  const seen = new Set<unknown>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    if (LocalRunPermissionsError.is(current)) {
      return current.harness;
    }
    seen.add(current);
    current = current.cause;
  }
  return null;
};

/** A stored answer may name a harness a newer server knows: that is none. */
export const withLocalRunHarness = (error: Error, stored: unknown): Error => {
  const harness = CHAT_LOCAL_RUN_HARNESSES.find((known) => known === stored);
  return harness === undefined || localRunHarnessFromThrown(error) !== null
    ? error
    : new LocalRunPermissionsError({
        message: error.message,
        harness,
        cause: error,
      });
};
