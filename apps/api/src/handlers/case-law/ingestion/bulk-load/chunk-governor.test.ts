import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { defaultConfig, type VerdictKind } from "@stll/db-load-gate/health";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  createChunkGovernor,
  governedRunExitCode,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";

const INITIAL = 500;
const FLOOR = 25;
/** Growth by a fifth after three calm chunks, from the floor to the start. */
const CALM_CHUNKS = 40;

const governorOver = (verdicts: () => VerdictKind, signal?: AbortSignal) => {
  let now = 1_000_000;
  let asked = 0;
  const chunks = createChunkGovernor({
    governor: {
      readVerdict: async () => {
        asked += 1;
        return await Promise.resolve({ kind: verdicts(), signals: [] });
      },
      config: { ...defaultConfig, busyWindows: [] },
      clock: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds;
        await Promise.resolve();
      },
    },
    initialSize: INITIAL,
    minSize: FLOOR,
    ...(signal && { signal }),
    onHold: () => undefined,
  });
  return { chunks, asked: () => asked };
};

const admittedSize = async ({
  admit,
}: Pick<ReturnType<typeof createChunkGovernor>, "admit">) => {
  const admission = await admit();
  return admission.type === "run"
    ? admission
    : expect.unreachable("the governor admits the chunk");
};

test("a survey's chunks are back at their first size once the load is calm", async () => {
  await assertProperty(
    "a survey's chunks are back at their first size once the load is calm",
    fc.asyncProperty(
      fc.array(fc.constantFrom("normal" as const, "degraded" as const), {
        maxLength: 30,
      }),
      // A chunk's read time grows with its decisions, up to 4 s at full size.
      fc.integer({ min: 1, max: 8 }),
      async (before, msPerDecision) => {
        let kind: VerdictKind = "normal";
        const { chunks } = governorOver(() => kind);
        const surveyOne = async () => {
          const { size } = await admittedSize(chunks);
          chunks.surveyed(size * msPerDecision);
          return size;
        };
        for (const verdict of before) {
          kind = verdict;
          await surveyOne();
        }
        kind = "normal";
        for (let calm = 0; calm < CALM_CHUNKS; calm += 1) {
          await surveyOne();
        }
        expect(await surveyOne()).toBe(INITIAL);
      },
    ),
    {},
  );
});

test("reads slower than their target shrink the next chunk", async () => {
  const { chunks } = governorOver(() => "normal");
  const first = await admittedSize(chunks);
  chunks.surveyed(60_000);
  expect((await admittedSize(chunks)).size).toBeLessThan(first.size);
});

test("a chunk that measures nothing is refused", async () => {
  const { chunks } = governorOver(() => "normal");
  await admittedSize(chunks);
  for (const nothing of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => {
      chunks.surveyed(nothing);
    }).toThrow("measures nothing");
    expect(() => {
      chunks.committed(nothing);
    }).toThrow("measures nothing");
  }
});

test("a grant covers as many decisions as were admitted, no more", async () => {
  const { chunks } = governorOver(() => "normal");
  const { grant, size } = await admittedSize(chunks);
  expect(() => {
    grant.assertCovers(size);
  }).not.toThrow();
  expect(() => {
    grant.assertCovers(size + 1);
  }).toThrow("ask the governor again");
});

test("a grant ends with its chunk, and with the governor's next answer", async () => {
  const { chunks } = governorOver(() => "normal");
  const ends = [
    async () => {
      chunks.surveyed(1);
      await Promise.resolve();
    },
    async () => {
      chunks.committed(1);
      await Promise.resolve();
    },
    async () => {
      chunks.refused();
      await Promise.resolve();
    },
    async () => {
      await chunks.recheck();
    },
  ];
  for (const end of ends) {
    const { grant } = await admittedSize(chunks);
    grant.assertCovers(1);
    await end();
    expect(() => {
      grant.assertCovers(1);
    }).toThrow("an earlier one's leave");
  }
});

test("a stopped run is told so before the load is asked about, and after", async () => {
  const before = new AbortController();
  const reason = new DOMException("The task was stopped", "AbortError");
  before.abort(reason);
  const stopped = governorOver(() => "normal", before.signal);
  expect(await rejectionOf(stopped.chunks.admit())).toBe(reason);
  expect(stopped.asked()).toBe(0);

  const during = new AbortController();
  const asking = governorOver(() => {
    during.abort(reason);
    return "normal";
  }, during.signal);
  expect(await rejectionOf(asking.chunks.admit())).toBe(reason);
  expect(asking.asked()).toBe(1);
});

test("only a stopped run asks to be run again, unless its refusal stands", () => {
  expect(governedRunExitCode({ type: "stopped" })).toBe(2);
  expect(governedRunExitCode({ type: "stopped", stop: "lane-busy" })).toBe(2);
  for (const [refusal, exitCode] of [
    ["ledger-moved", 2],
    ["ledger-mismatch", 1],
  ] as const) {
    expect(
      governedRunExitCode({
        type: "stopped",
        stop: { type: "refused", refusal: { type: refusal } },
      }),
    ).toBe(exitCode);
  }
  expect(governedRunExitCode({ type: "refused" })).toBe(1);
  for (const type of ["surveyed", "loaded", "restored", "complete"]) {
    expect(governedRunExitCode({ type })).toBe(0);
  }
});
