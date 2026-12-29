import { EventType } from "@tanstack/ai";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { AI_FAILURE_CODES, isAIFailureCode } from "@stll/api-contract";
import { assertProperty } from "@stll/property-testing";

import {
  createComputer,
  localSource,
} from "@/api/tests/helpers/fake-local-computer";

/** The code the turn ends with when its computer reports `code`. */
const endingCodeOf = async (code: string | undefined) => {
  const computer = createComputer();
  computer.events([
    {
      type: EventType.RUN_ERROR,
      message: "The run failed.",
      ...(code === undefined ? {} : { code }),
    },
  ]);
  computer.finish("failed");
  const codes: (string | undefined)[] = [];
  for await (const chunk of localSource(computer)(
    new AbortController().signal,
  )) {
    if (chunk.type === EventType.RUN_ERROR) {
      codes.push(chunk.code);
    }
  }
  return codes;
};

test("a local run's failure ends the turn with a code the contract lists", async () => {
  await assertProperty(
    "local-run-failure-code",
    fc.asyncProperty(
      fc.option(
        fc.oneof(
          fc.constantFrom(...Object.values(AI_FAILURE_CODES)),
          fc.constantFrom("provider-error", "sidecar.buffer_full"),
          fc.string(),
        ),
        { nil: undefined },
      ),
      async (code) => {
        expect(await endingCodeOf(code)).toEqual([
          isAIFailureCode(code) ? code : AI_FAILURE_CODES.local_runner_failed,
        ]);
      },
    ),
  );
});
