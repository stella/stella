import { EventType } from "@tanstack/ai";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { AI_FAILURE_CODES, HARNESS_FAILURE_KINDS } from "@stll/api-contract";
import { chatLocalRunFailedHarnessOf } from "@stll/api-contract/chat-run-target";
import { assertProperty } from "@stll/property-testing";

import {
  createComputer,
  localSource,
} from "@/api/tests/helpers/fake-local-computer";

/** The codes a computer's harness names its failures with. */
const HARNESS_CODES = new Set<string>(
  HARNESS_FAILURE_KINDS.map((kind) => AI_FAILURE_CODES[kind]),
);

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

test("a local run's failure ends the turn with a code of its harness", async () => {
  await assertProperty(
    "a local run's failure ends the turn with a code of its harness",
    fc.property(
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
          code !== undefined && HARNESS_CODES.has(code)
            ? code
            : AI_FAILURE_CODES.local_runner_failed,
        ]);
      },
    ),
  );
});

test("a failure about the run's permissions names the harness to update, whatever its computer says", async () => {
  for (const [code, harness] of [
    [AI_FAILURE_CODES.local_runner_permissions_not_kept, "codex"],
    [AI_FAILURE_CODES.local_runner_permissions_changed, null],
    [AI_FAILURE_CODES.local_runner_tools_unavailable, null],
  ] as const) {
    const computer = createComputer();
    computer.events([
      {
        type: EventType.RUN_ERROR,
        message: "The run failed.",
        code,
        metadata: { localRunFailedHarness: "claude-code" },
      },
    ]);
    computer.finish("failed");
    const named: (string | null)[] = [];
    for await (const chunk of localSource(computer)(
      new AbortController().signal,
    )) {
      if (chunk.type === EventType.RUN_ERROR) {
        named.push(chatLocalRunFailedHarnessOf(chunk.metadata));
      }
    }
    expect({ code, named }).toEqual({ code, named: [harness] });
  }
});

test("a disk_full rejection ends the turn with local_runner_disk_full rather than local_runner_unavailable", async () => {
  const computer = createComputer();
  computer.reject("disk_full");
  const codes: (string | undefined)[] = [];
  for await (const chunk of localSource(computer)(
    new AbortController().signal,
  )) {
    if (chunk.type === EventType.RUN_ERROR) {
      codes.push(chunk.code);
    }
  }
  expect(codes).toEqual([AI_FAILURE_CODES.local_runner_disk_full]);
});
