import { describe, expect, test } from "bun:test";

import {
  AI_ERROR_KINDS,
  AI_FAILURE_CODES,
  aiRunFailure,
} from "@stll/api-contract/ai-errors";

import { isClassifiedRunError } from "./chat-provider-diagnostic";

/** The error the SDK builds from a RUN_ERROR's message and code. */
const runError = ({ code, message }: { code: string; message: string }) =>
  Object.assign(new Error(message), { code });

describe("isClassifiedRunError", () => {
  test.each(AI_ERROR_KINDS)(
    "reads %s from the message, whichever code comes with it",
    (kind) => {
      const failure = aiRunFailure(kind);
      const classified = kind !== "unknown";
      expect(isClassifiedRunError(runError(failure))).toBe(classified);
      // A delivery failure carries the REST code beside the same message.
      expect(
        isClassifiedRunError(
          runError({ ...failure, code: AI_FAILURE_CODES[kind] }),
        ),
      ).toBe(classified);
      // An error with no code did not come from a run.
      expect(isClassifiedRunError(new Error(failure.message))).toBe(false);
    },
  );
});
