import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { act, renderHook } = await import("@testing-library/react");
const { useTextSubmission } = await import("./use-text-submission");
afterAll(async () => {
  await unregisterDomEnvironment();
});

const text = fc.constantFrom("Original", " Edited ", "", "Original ");
const round = fc.record({
  before: fc.array(text, { maxLength: 2 }),
  during: fc.array(text, { maxLength: 3 }),
  attempts: fc.integer({ min: 1, max: 4 }),
  accepted: fc.boolean(),
});

test("editable submissions clear only an accepted unchanged revision across retries", async () => {
  await assertProperty(
    "editable submissions clear only an accepted unchanged revision across retries",
    fc.asyncProperty(
      fc.array(round, { minLength: 1, maxLength: 6 }),
      async (rounds) => {
        const writes: string[] = [];
        let acknowledgements = 0;
        let reply = Promise.withResolvers<boolean>();
        const { result, unmount } = renderHook(() =>
          useTextSubmission({
            initial: "Original",
            onSubmit: async (value) => {
              writes.push(value);
              return await reply.promise;
            },
            onAcknowledged: () => {
              acknowledgements += 1;
            },
          }),
        );
        let expected = "Original";
        let clears = 0;
        try {
          for (const { before, during, attempts, accepted } of rounds) {
            const pending = Promise.withResolvers<boolean>();
            reply = pending;
            act(() => {
              for (const value of before) {
                result.current.edit(value);
              }
              for (let i = 0; i < attempts; i += 1) {
                result.current.save();
              }
            });
            expected = before.at(-1) ?? expected;
            expect(writes.splice(0)).toEqual([expected.trim()]);
            expect(result.current.saving).toBe(true);
            await act(async () => {
              for (const value of during) {
                result.current.edit(value);
              }
              result.current.save();
              pending.resolve(accepted);
              await pending.promise;
            });
            if (accepted && during.length === 0) {
              clears += 1;
              expected = "";
            } else {
              expected = during.at(-1) ?? expected;
            }
            expect(writes).toEqual([]);
            expect(result.current.text).toBe(expected);
            expect(result.current.saving).toBe(false);
            expect(acknowledgements).toBe(clears);
          }
        } finally {
          unmount();
          reply.resolve(false);
        }
      },
    ),
    { numRuns: 40 },
  );
});
