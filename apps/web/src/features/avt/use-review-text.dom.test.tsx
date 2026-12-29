import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { act, renderHook } = await import("@testing-library/react");
const { useTextSubmission } = await import("@/hooks/use-text-submission");

afterAll(async () => {
  await unregisterDomEnvironment();
});

const exercise = async (
  edits: string[],
  accepted: boolean,
  attempts: number,
) => {
  const reply = Promise.withResolvers<boolean>();
  const writes: string[] = [];
  let closes = 0;
  const initial = "Signed copy";
  const { result, unmount } = renderHook(() =>
    useTextSubmission({
      initial,
      onSubmit: async (text) => {
        writes.push(text);
        return await reply.promise;
      },
      onAcknowledged: () => {
        closes += 1;
      },
    }),
  );
  try {
    act(() => {
      for (let i = 0; i < attempts; i += 1) {
        result.current.save();
      }
    });
    expect(writes).toEqual([initial]);
    expect(result.current.saving).toBe(true);
    for (const text of edits) {
      act(() => result.current.edit(text));
    }
    await act(async () => {
      reply.resolve(accepted);
      await reply.promise;
    });
    expect(result.current.saving).toBe(false);
    expect(result.current.text).toBe(edits.at(-1) ?? (accepted ? "" : initial));
    expect(closes).toBe(accepted && edits.length === 0 ? 1 : 0);
  } finally {
    unmount();
    reply.resolve(false);
  }
};

test("a review save owns one submission and only closes its unchanged revision", async () => {
  await exercise(["Amended", "Signed copy"], true, 2);
  await assertProperty(
    "a review save owns one submission and only closes its unchanged revision",
    fc.asyncProperty(
      fc.array(fc.constantFrom("Signed copy", "Revised", ""), { maxLength: 5 }),
      fc.boolean(),
      fc.integer({ min: 1, max: 4 }),
      exercise,
    ),
    { numRuns: 32 },
  );
});
