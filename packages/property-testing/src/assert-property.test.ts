import { expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import { propertyConfig, runDetails } from "@stll/property-testing";
import { createTestState } from "@stll/test-state";

import {
  assertProperty,
  failureFingerprint,
  PropertyAssertionError,
  runProperty,
} from "./index";
import { rejectionOf } from "./rejection";

const ENV_KEYS = [
  "CI",
  "PROPERTY_TEST_SEED",
  "PROPERTY_TEST_PATH",
  "PROPERTY_TEST_NUM_RUNS_FACTOR",
  "PROPERTY_TEST_TIME_LIMIT_MS",
  "PROPERTY_TEST_REDACT",
];
const state = createTestState({ file: import.meta.path, config: {} });
const neutralEnv = (): void => {
  for (const key of ENV_KEYS) {
    state.deleteEnv(key);
  }
};

const FILE = "packages/property-testing/src/assert-property.test.ts";
const PIN = {
  seed: 123,
  path: "0",
  note: "Regression coverage",
  date: "2026-09-30",
};

test("identifies the calling test with an explicit id", async () => {
  neutralEnv();
  expect(
    String(
      await rejectionOf(
        assertProperty(
          "identifies the calling test with an explicit id",
          fc.property(fc.constant(1), () => false),
        ),
      ),
    ),
  ).toContain(`"${FILE}::identifies the calling test with an explicit id"`);
});

test("replays pins before examples and generation for sync and async properties", async () => {
  neutralEnv();
  for (const asyncMode of [false, true]) {
    const values: number[] = [];
    const predicate = (value: number): boolean => {
      values.push(value);
      return true;
    };
    const property = asyncMode
      ? fc.property(fc.constant(1), predicate)
      : fc.property(fc.constant(1), predicate);
    await runProperty({
      file: FILE,
      id: "replay order",
      property,
      params: { numRuns: 2, examples: [[99]] },
      pinned: [PIN],
    });
    expect(values).toEqual([1, 1, 99, 1]);
  }
});

test("a pinned shrunk path tests its full count when most values are skipped", async () => {
  neutralEnv();
  for (const asyncMode of [false, true]) {
    let skipping = false;
    let seen = 0;
    let tested = 0;
    const predicate = (value: string): boolean => {
      seen += 1;
      // Two of three values do not meet the precondition.
      fc.pre(!skipping || seen % 3 === 0);
      tested += 1;
      return skipping || value.length <= 3;
    };
    const arbitrary = fc.string({ maxLength: 200, minLength: 100 });
    const property = asyncMode
      ? fc.property(arbitrary, async (value) => predicate(value))
      : fc.property(arbitrary, predicate);
    const found = await runDetails(
      property,
      propertyConfig({ numRuns: 1, seed: 123 }),
    );
    expect(found.counterexamplePath ?? "").toContain(":");

    skipping = true;
    seen = 0;
    tested = 0;
    await runProperty({
      file: FILE,
      id: "bounded replay with a precondition",
      property,
      params: { numRuns: 5 },
      pinned: [{ ...PIN, path: "0:0" }],
    });
    // Five replayed values, then the generated five.
    expect(tested).toBe(10);
    expect(seen).toBe(30);
  }
});

test("a pinned shrunk path runs no more values than the property's own count", async () => {
  neutralEnv();
  for (const asyncMode of [false, true]) {
    let failing = true;
    let values: string[] = [];
    let hooks = 0;
    const predicate = (value: string): boolean => {
      values.push(value);
      return !(failing && value.length > 3);
    };
    const countHook = () => {
      hooks += 1;
    };
    const arbitrary = fc.string({ maxLength: 200, minLength: 100 });
    const property = asyncMode
      ? fc.property(arbitrary, async (value) => predicate(value))
      : fc.property(arbitrary, predicate);
    const found = await runDetails(
      property,
      propertyConfig({ numRuns: 1, seed: 123 }),
    );
    const recorded = found.counterexample?.at(0) ?? "";
    const pin = { ...PIN, path: found.counterexamplePath ?? "" };
    expect(pin.path).toContain(":");
    const options = {
      file: FILE,
      id: "bounded replay",
      property,
      params: {
        numRuns: 2,
        plugins: [fc.beforeEach(countHook), fc.afterEach(countHook)],
      },
      pinned: [{ ...pin, path: "0:0" }],
    };

    failing = false;
    values = [];
    hooks = 0;
    await runProperty(options);
    // Two replayed values, then the generated two.
    expect(values).toHaveLength(4);
    expect(hooks).toBe(8);

    // A value that fails again is reported from the recorded path.
    failing = true;
    values = [];
    const failure = await rejectionOf(
      (async () => {
        await runProperty({ ...options, pinned: [pin] });
      })(),
    );
    expect(String(failure)).toContain(`PROPERTY_TEST_PATH='${pin.path}`);
    expect(values.at(0)).toBe(recorded);
  }
});

/** The pin a failure's report offers, or undefined where it offers none. */
const offeredPin = (failure: unknown) => {
  const json = /\nPin: (\{.*\}) in /u.exec(String(failure))?.[1];
  if (json === undefined) {
    return undefined;
  }
  const hint: Record<string, { path?: string; seed: number }[]> =
    JSON.parse(json);
  return Object.values(hint).at(0)?.at(0);
};

test("a drawn failure replays from its report, whatever examples precede it", async () => {
  for (const examples of [[], [[1]], [[1], [2], [3]]] satisfies [number][][]) {
    neutralEnv();
    let failing = true;
    let values: number[] = [];
    const options = {
      file: FILE,
      id: "replay after examples",
      property: fc.property(
        fc.integer({ max: 1_000_000, min: 100 }),
        async (value) => {
          values.push(value);
          return !(failing && value > 5000 && value % 7 === 0);
        },
      ),
      params: { examples, numRuns: 500, seed: 123 },
    };
    const failure = await rejectionOf(runProperty({ ...options, pinned: [] }));
    const found = values.findLast((value) => value > 5000 && value % 7 === 0);
    const pin = offeredPin(failure);
    if (found === undefined || pin === undefined) {
      throw new TypeError("Expected a failure with a pin");
    }
    const { path = "" } = pin;
    // Shrunk at least once, so the path is more than a position.
    expect(path).toContain(":");
    expect(String(failure)).toContain(`PROPERTY_TEST_PATH='${path}'`);
    expect(String(failure)).toContain(`path: "${path}"`);

    failing = false;
    values = [];
    await runProperty({ ...options, pinned: [{ ...PIN, ...pin }] });
    expect(values.at(0)).toBe(found);

    state.setEnv("PROPERTY_TEST_SEED", String(pin.seed));
    state.setEnv("PROPERTY_TEST_PATH", path);
    values = [];
    await runProperty({ ...options, pinned: [] });
    expect(values.at(0)).toBe(found);
  }
});

test("generated values span the lengths a generator allows", async () => {
  neutralEnv();
  let longest = 0;
  await assertProperty(
    "generated values span the lengths a generator allows",
    fc.property(fc.array(fc.nat(), { maxLength: 400 }), (values) => {
      longest = Math.max(longest, values.length);
    }),
  );
  expect(longest).toBeGreaterThan(300);
  expect(longest).toBeLessThanOrEqual(400);
});

/** The report lists failing values up to this many characters in all, so a
 *  single longer one already has to stay out of the list. */
const LONG_VALUE = 10_000;

test("a long failing value ends its shrinking in time and still replays", async () => {
  neutralEnv();
  state.setEnv("CI", "true");
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const asyncMode of [false, true]) {
      let clock = 0;
      let failing = true;
      let values: string[] = [];
      const predicate = (value: string): boolean => {
        clock += 400;
        values.push(value);
        return !(failing && value.length > LONG_VALUE);
      };
      const arbitrary = fc.string({ maxLength: 1.5 * LONG_VALUE });
      const options = {
        file: FILE,
        id: "long value",
        property: asyncMode
          ? fc.property(arbitrary, async (value) => predicate(value))
          : fc.property(arbitrary, predicate),
        params: {},
        now: () => clock,
      };
      const failure = await rejectionOf(
        (async () => {
          await runProperty({ ...options, pinned: [] });
        })(),
      );
      const first = values.findIndex((value) => value.length > LONG_VALUE);
      // Each run takes 400 ms, so five runs after the first failure fill 2 s.
      expect(values).toHaveLength(first + 6);
      const smallest = values.findLast((value) => value.length > LONG_VALUE);
      const pin = offeredPin(failure);
      if (smallest === undefined || pin === undefined) {
        throw new TypeError("Expected a failure with a pin");
      }
      const { path = "" } = pin;
      expect(String(failure)).toContain(fc.stringify(smallest));
      // The list of failing values stays out; the value itself is there once.
      expect(String(failure).length).toBeLessThan(2 * smallest.length);
      expect(String(failure).split("\n").at(-1)).toStartWith(
        `Replay (shrinking ran out of time, so this value may not be the smallest): PROPERTY_TEST_SEED=${pin.seed} PROPERTY_TEST_PATH='${path}'`,
      );

      values = [];
      const again = await rejectionOf(
        (async () => {
          await runProperty({ ...options, pinned: [{ ...PIN, ...pin }] });
        })(),
      );
      const smaller = values.findLast((value) => value.length > LONG_VALUE);
      // The replay starts at the reported value and shrinks on from there.
      expect(offeredPin(again)?.path).toStartWith(`${path}:`);
      expect(smaller?.length ?? 0).toBeLessThan(smallest.length);

      failing = false;
      values = [];
      await runProperty({
        ...options,
        // Only the replayed value counts here, not a hundred more long ones.
        params: { numRuns: 1 },
        pinned: [{ ...PIN, ...pin }],
      });
      expect(values.at(0)).toBe(smallest);
    }
  } finally {
    log.mockRestore();
  }
});

test("shrinking ends in time when a hook fails", async () => {
  neutralEnv();
  for (const asyncMode of [false, true]) {
    let clock = 0;
    let attempts = 0;
    const failHook = (): void => {
      clock += 400;
      attempts += 1;
      throw new TypeError("hook failed");
    };
    const arbitrary = fc.string({ minLength: 100, maxLength: 200 });
    const failure = await rejectionOf(
      (async () => {
        await runProperty({
          file: FILE,
          id: "failing hook",
          property: asyncMode
            ? fc.property(arbitrary, async () => true)
            : fc.property(arbitrary, () => true),
          params: {
            plugins: [
              fc.beforeEach(asyncMode ? async () => failHook() : failHook),
            ],
          },
          pinned: [],
          now: () => clock,
        });
      })(),
    );
    expect(failure).toHaveProperty("cause.message", "hook failed");
    expect(attempts).toBe(6);
  }
});

test("a replay command starts at its own value, before a pin that fails", async () => {
  for (const asyncMode of [false, true]) {
    neutralEnv();
    state.setEnv("PROPERTY_TEST_SEED", "456");
    state.setEnv("PROPERTY_TEST_PATH", "3");
    const values: number[] = [];
    const predicate = (value: number): boolean => {
      values.push(value);
      return false;
    };
    const failure = await rejectionOf(
      (async () => {
        await runProperty({
          file: FILE,
          id: "replay before pins",
          property: asyncMode
            ? fc.property(fc.nat(), async (value) => predicate(value))
            : fc.property(fc.nat(), predicate),
          params: {},
          pinned: [PIN],
        });
      })(),
    );
    const [expected] = await fc.sample(fc.nat(), { seed: 456, path: "3" });
    expect(values.at(0)).toBe(expected);
    expect(String(failure)).toContain("PROPERTY_TEST_SEED=456");
  }
});

test("a failing example is reported as one, with nothing to pin", async () => {
  neutralEnv();
  const values: number[] = [];
  const failure = await rejectionOf(
    runProperty({
      file: FILE,
      id: "failing example",
      property: fc.property(fc.nat({ max: 9 }), async (value) => {
        values.push(value);
        return value !== 99;
      }),
      params: { examples: [[7], [99]], numRuns: 5 },
      pinned: [],
    }),
  );

  expect(values).toEqual([7, 99]);
  expect(offeredPin(failure)).toBeUndefined();
  expect(String(failure)).toContain("PROPERTY_TEST_PATH='' ");
  expect(String(failure)).toContain("Example 2 of the test's own fails");
});

test("a failing pin stops generation and carries a reproducible report", async () => {
  neutralEnv();
  let calls = 0;
  expect(
    String(
      await rejectionOf(
        runProperty({
          file: FILE,
          id: "pinned failure",
          property: fc.property(fc.constant(1), () => {
            calls++;
            return false;
          }),
          params: { numRuns: 1, examples: [[99]] },
          pinned: [PIN],
        }),
      ),
    ),
  ).toMatch(
    /Replay: PROPERTY_TEST_SEED=123 PROPERTY_TEST_PATH='0' bun run --cwd/u,
  );
  expect(calls).toBe(1);
});

test("replay commands retain the owning runner and property preload", async () => {
  neutralEnv();
  state.setEnv("PROPERTY_TEST_NUM_RUNS_FACTOR", "10");
  const preload = "--preload @stll/property-testing/preload";
  for (const [file, command] of [
    [
      "apps/api/src/example.property.test.ts",
      "bun run --cwd 'apps/api' test:property './src/example.property.test.ts'",
    ],
    [
      "packages/conditions/src/example.property.test.ts",
      "bun run --cwd 'packages/conditions' test:property './src/example.property.test.ts'",
    ],
    [
      "packages/property-testing/src/example.property.test.ts",
      `bun run --cwd 'packages/property-testing' test ${preload} './src/example.property.test.ts'`,
    ],
    [
      "scripts/example.property.test.ts",
      `bun test ${preload} './scripts/example.property.test.ts'`,
    ],
    [
      "scripts/ci/example.property.test.ts",
      `bun test ${preload} './scripts/ci/example.property.test.ts'`,
    ],
    [
      ".oxlint-plugins/__tests__/example.test.ts",
      `bun test ${preload} './.oxlint-plugins/__tests__/example.test.ts'`,
    ],
  ] as const) {
    expect(
      String(
        await rejectionOf(
          runProperty({
            file,
            id: "replay [id]",
            property: fc.property(fc.constant(1), () => false),
            params: { numRuns: 1 },
            pinned: [PIN],
          }),
        ),
      ),
    ).toContain(
      `Replay: PROPERTY_TEST_SEED=123 PROPERTY_TEST_PATH='0' PROPERTY_TEST_NUM_RUNS_FACTOR=10 ${command} -t 'replay \\[id\\]'`,
    );
  }
});

test("a table test's replay matches each case's title", async () => {
  neutralEnv();
  expect(
    String(
      await rejectionOf(
        runProperty({
          file: "packages/conditions/src/example.property.test.ts",
          id: "%s holds for $name at 100%% [cases]",
          property: fc.property(fc.constant(1), () => false),
          params: { numRuns: 1 },
          pinned: [PIN],
        }),
      ),
    ),
  ).toContain("-t '.* holds for .* at 100% \\[cases\\]'");
});

test("honors an environment replay path only for its matching explicit seed", () => {
  neutralEnv();
  state.setEnv("PROPERTY_TEST_SEED", "123");
  state.setEnv("PROPERTY_TEST_PATH", "4:2");
  expect(propertyConfig({ seed: 123 }).path).toBe("4:2");
  expect(propertyConfig({ seed: 456, path: "0" }).path).toBe("0");
  expect(propertyConfig({ seed: 456 }).path).toBeUndefined();
  state.deleteEnv("PROPERTY_TEST_SEED");
  expect(propertyConfig({ seed: 123 }).path).toBeUndefined();
});

test("rejects a malformed replay path only when it would be replayed", () => {
  neutralEnv();
  state.setEnv("PROPERTY_TEST_SEED", "123");
  for (const malformed of ["-1", "Infinity", "1:x", "1:", " 1", "1.5"]) {
    state.setEnv("PROPERTY_TEST_PATH", malformed);
    expect(() => propertyConfig({ seed: 123 })).toThrow(
      "PROPERTY_TEST_PATH must be colon-separated non-negative integers",
    );
    expect(propertyConfig({ seed: 456 }).path).toBeUndefined();
  }
  state.setEnv("PROPERTY_TEST_PATH", "0:12:3");
  expect(propertyConfig({ seed: 123 }).path).toBe("0:12:3");
});

test("time boxes only exploratory generation and leaves interruption non-failing", async () => {
  neutralEnv();
  state.setEnv("PROPERTY_TEST_TIME_LIMIT_MS", "50");
  expect(propertyConfig().plugins).toBeUndefined();
  state.setEnv("PROPERTY_TEST_NUM_RUNS_FACTOR", "10");
  const callerPlugin: fc.Plugin<[number]> = () => ({});
  const withCallerPlugin = propertyConfig({ plugins: [callerPlugin] }).plugins;
  expect(withCallerPlugin).toHaveLength(2);
  expect(withCallerPlugin?.[0]).toBe(callerPlugin);
  // 1000 runs of 20 ms would take 20 s; the 50 ms box stops them after a few
  // successes, and the interrupted run still passes.
  let calls = 0;
  await runProperty({
    file: FILE,
    id: "time boxed",
    property: fc.property(fc.nat(), async () => {
      calls++;
      await Bun.sleep(20);
      return true;
    }),
    params: { numRuns: 100 },
    pinned: [],
  });
  expect(calls).toBeGreaterThan(0);
  expect(calls).toBeLessThan(100);
  state.setEnv("PROPERTY_TEST_TIME_LIMIT_MS", "invalid");
  expect(() => propertyConfig()).toThrow(
    "PROPERTY_TEST_TIME_LIMIT_MS must be a positive integer",
  );
});

test("emits one CI marker per failure and omits redacted counterexamples", async () => {
  neutralEnv();
  state.setEnv("CI", "true");
  state.setEnv("PROPERTY_TEST_NUM_RUNS_FACTOR", "1.1");
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const redacted of [false, true]) {
      if (redacted) {
        state.setEnv("PROPERTY_TEST_REDACT", "1");
      }
      expect(
        await rejectionOf(
          runProperty({
            file: FILE,
            id: "marker",
            property: fc.property(fc.constant("private"), () => false),
            params: { numRuns: 1 },
            pinned: [],
          }),
        ),
      ).toBeInstanceOf(PropertyAssertionError);
      const line = log.mock.calls.at(-1)?.at(0);
      expect(typeof line).toBe("string");
      if (typeof line !== "string") {
        throw new TypeError("Expected marker line");
      }
      expect(line.startsWith("STELLA_PROPERTY_FAILURE ")).toBe(true);
      const record: unknown = JSON.parse(
        line.slice("STELLA_PROPERTY_FAILURE ".length),
      );
      expect(record).toMatchObject({
        file: FILE,
        id: "marker",
        factor: 1.1,
        fingerprint: expect.stringMatching(/^[a-f\d]{16}$/u),
        replay: expect.stringContaining("bun run --cwd"),
      });
      expect(line.includes('"counterexample"')).toBe(!redacted);
    }
    expect(log).toHaveBeenCalledTimes(2);
  } finally {
    log.mockRestore();
  }
});

test("fingerprints ignore generated values but distinguish assertion and id", () => {
  const variants = [
    'Expected "alpha" at 123',
    "Expected 'beta' at -456",
    "Expected `gamma` at 3.14",
    "Expected 01234567-89ab-cdef-0123-456789abcdef at 0xdeadbeef",
    "Expected abcdef1234567890 at 12",
  ];
  const fingerprints = variants.map((error) =>
    failureFingerprint({ id: "invariant", error }),
  );
  expect(new Set(fingerprints).size).toBe(1);
  expect(
    failureFingerprint({ id: "other", error: variants.at(0) ?? "" }),
  ).not.toBe(fingerprints.at(0));
  expect(
    failureFingerprint({ id: "invariant", error: "Different assertion" }),
  ).not.toBe(fingerprints.at(0));
  expect(
    failureFingerprint({ id: "invariant", error: "failure\nstack 123" }),
  ).toBe(failureFingerprint({ id: "invariant", error: "failure\nstack 456" }));
});

test("async failures reject with replay details before generated examples", async () => {
  neutralEnv();
  const values: number[] = [];
  const property = fc.property(fc.constant(1), async (value) => {
    values.push(value);
    return false;
  });
  const failure = await rejectionOf(
    runProperty({
      file: FILE,
      id: "async replay",
      property,
      params: { numRuns: 1, examples: [[99]] },
      pinned: [PIN],
    }),
  );
  expect(failure).toBeInstanceOf(PropertyAssertionError);
  expect(String(failure)).toContain("Replay: PROPERTY_TEST_SEED=123");
  expect(values).toEqual([1]);
});

test("pins retain their own paths under a different environment replay", async () => {
  neutralEnv();
  state.setEnv("PROPERTY_TEST_SEED", "456");
  state.setEnv("PROPERTY_TEST_PATH", "999");
  let runs = 0;
  expect(
    String(
      await rejectionOf(
        runProperty({
          file: FILE,
          id: "own pinned path",
          // The replayed value passes and the pin, run after it, fails.
          property: fc.property(fc.constant(1), () => {
            runs += 1;
            return runs === 1;
          }),
          params: { numRuns: 1 },
          pinned: [PIN],
        }),
      ),
    ),
  ).toContain("PROPERTY_TEST_PATH='0'");
});

test("nightly time limits cannot truncate pinned replays", async () => {
  neutralEnv();
  state.setEnv("PROPERTY_TEST_NUM_RUNS_FACTOR", "10");
  state.setEnv("PROPERTY_TEST_TIME_LIMIT_MS", "1");
  state.setEnv("PROPERTY_TEST_SEED", "456");
  let calls = 0;
  const property = fc.property(fc.constant(1), async () => {
    calls++;
    await Bun.sleep(2);
    return true;
  });
  // The generated run interrupts before its first result; the pin must finish first.
  const failure = await rejectionOf(
    runProperty({
      file: FILE,
      id: "untruncated pins",
      property,
      params: { numRuns: 1 },
      pinned: [PIN],
    }),
  );
  expect(failure).toBeInstanceOf(PropertyAssertionError);
  expect(String(failure)).toContain("Replay: PROPERTY_TEST_SEED=456");
  expect(calls).toBeGreaterThanOrEqual(10);
  expect(calls).toBeLessThan(12);
});
