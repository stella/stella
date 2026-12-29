import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { createFailureRecorder, RECORDED_TESTS } from "./flake-gate-failures";

const recordedIn = (output: string) => {
  const recorder = createFailureRecorder();
  recorder.acceptText(output);
  return Object.fromEntries(recorder.failures);
};

// Bun's output of a run on a busy machine, shortened: the component logs an
// error of its own before the check fails, and later tests print more.
const RUN = `bun test v1.5.0 (0f1e2d3c)

apps/web/src/chat.dom.test.tsx:
error: Usage limit reached.
      at connect (/work/apps/web/src/chat-runtime.ts:866:37)

(pass) keeps the draft [167.61ms]
12 | code
error: Stream response body read failed
      at read (/work/node_modules/ai/index.js:3:1)

41 |   expect(shown()).toBe("next question");
                       ^
error: expect(received).toBe(expected)

Expected: "next question"
Received: "first question"

      at toBe (/work/node_modules/bun/expect.js:1:1)
      at <anonymous> (apps/web/src/chat.dom.test.tsx:41:19)
(fail) shows the next question [4686.69ms]
(fail) waits for the answer [5000.10ms]
  ^ this test timed out after 5000ms.
TypeError: the reader is closed
      at close (apps/web/src/reader.ts:7:3)
closing the page
error: hook left a timer
      at <anonymous> (apps/web/src/chat.dom.test.tsx:9:5)
(fail) closes the reader [3.10ms]
(fail) says nothing [1.00ms]
error: printed by a passing test
(pass) prints an error [2.00ms]

4 tests failed:
error: printed after the last test
(fail) shows the next question [4686.69ms]
(fail) says nothing [1.00ms]

 2 pass
 4 fail
`;

const RECORDED = {
  "shows the next question":
    'error: expect(received).toBe(expected)\nExpected: "next question"\nReceived: "first question"\nat apps/web/src/chat.dom.test.tsx:41',
  "waits for the answer": "^ this test timed out after 5000ms.",
  "closes the reader":
    "TypeError: the reader is closed\nat apps/web/src/reader.ts:7\nerror: hook left a timer\nat apps/web/src/chat.dom.test.tsx:9",
  "says nothing": "",
};

test("each failed test keeps its own error, its values and where it is from", () => {
  expect(recordedIn(RUN)).toEqual(RECORDED);
});

test("a test that fails twice keeps its first error", () => {
  const failing = (value: number) =>
    `error: expect(received).toBe(expected)\nReceived: ${value}\n(fail) counts [1.00ms]\n`;
  expect(recordedIn(failing(1) + failing(2))).toEqual({
    counts: "error: expect(received).toBe(expected)\nReceived: 1",
  });
});

test("a list with a failed test too many says that it is incomplete", () => {
  const recorder = createFailureRecorder();
  for (let index = 0; index < RECORDED_TESTS; index += 1) {
    recorder.acceptText(`(fail) old ${index} [1.00ms]\n`);
  }
  // A test that failed before adds nothing.
  recorder.acceptText("(fail) old 0 [1.00ms]\n");
  expect(recorder.hasMoreFailures()).toBe(false);
  recorder.acceptText("(fail) new [1.00ms]\n");
  expect(recorder.failures.size).toBe(RECORDED_TESTS);
  expect(recorder.hasMoreFailures()).toBe(true);
});

test("a failure after a printed closing list is still recorded", () => {
  expect(
    recordedIn("2 tests failed:\nerror: closed\n(fail) closes [1.00ms]\n"),
  ).toEqual({ closes: "error: closed" });
});

test("a long error is cut and still says where it is from", () => {
  const recorded = recordedIn(
    `error: expect(received).toEqual(expected)\n${"+ value\n".repeat(30)}${"x".repeat(9000)}\n      at <anonymous> (a.test.ts:3:1)\n(fail) compares [1.00ms]\n`,
  );
  expect(recorded["compares"]).toStartWith("error: expect(received)");
  expect(recorded["compares"]).toEndWith("\nat a.test.ts:3");
  expect(recorded["compares"]?.length).toBeLessThan(1300);
});

test("neither the size of the pieces nor what later tests print changes the record", async () => {
  await assertProperty(
    "neither the size of the pieces nor what later tests print changes the record",
    fc.property(
      fc.array(fc.integer({ min: 1, max: 200 }), {
        minLength: 1,
        maxLength: 20,
      }),
      fc.array(fc.constantFrom("noise", "error: noise", "Expected: noise"), {
        maxLength: 50,
      }),
      (sizes, later) => {
        const output = `${RUN}${later.map((line) => `${line}\n(pass) prints\n`).join("")}`;
        const recorder = createFailureRecorder();
        let start = 0;
        for (let piece = 0; start < output.length; piece += 1) {
          const size = sizes[piece % sizes.length] ?? output.length;
          recorder.acceptText(output.slice(start, start + size));
          start += size;
        }
        expect(Object.fromEntries(recorder.failures)).toEqual(RECORDED);
      },
    ),
  );
});
