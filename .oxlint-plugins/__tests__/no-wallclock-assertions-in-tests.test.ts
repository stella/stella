import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "no-wallclock-assertions-in-tests";
const lint = async (source: string) =>
  lintSingleRule(RULE, source, { sourcePath: "x.test.ts" });

const ELAPSED_ASSERTION =
  "expect(performance.now() - start).toBeLessThan(100);";

describe(RULE, () => {
  test("reads an instant shifted by a constant as an instant", async () => {
    expect(
      await lint(
        [
          'import { expect } from "bun:test";',
          "const start = performance.now();",
          "const end = performance.now();",
          "expect(end - (start + 1000)).toBeLessThan(100);",
          "expect(end - (start - 1000)).toBeLessThan(100);",
          "expect(end - (1000 + start)).toBeLessThan(100);",
          "expect(1000 + start).toBe(1000 + start);",
        ].join("\n"),
      ),
    ).toEqual([4, 5, 6]);
  });

  test("rejects all ordered elapsed matchers, including modifiers", async () => {
    expect(
      await lint(
        [
          'import { expect } from "bun:test";',
          "const start = performance.now();",
          ELAPSED_ASSERTION,
          "expect(performance.now() - start).toBeLessThanOrEqual(100);",
          "expect(performance.now() - start).not.toBeGreaterThan(100);",
          "expect(performance.now() - start).resolves.toBeGreaterThanOrEqual(100);",
        ].join("\n"),
      ),
    ).toEqual([3, 4, 5, 6]);
  });

  test.each([
    "toBeLessThan(elapsed)",
    "toBeLessThanOrEqual(elapsed)",
    "toBeGreaterThan(elapsed)",
    "toBeGreaterThanOrEqual(elapsed)",
    "toBeCloseTo(elapsed)",
    "toBeWithin(elapsed, 200)",
    "toBeWithin(0, elapsed)",
  ])("rejects elapsed time in the expected argument: %s", async (matcher) => {
    expect(
      await lint(
        [
          'import { expect } from "bun:test";',
          "const elapsed = performance.now() - performance.now();",
          `expect(100).${matcher};`,
        ].join("\n"),
      ),
    ).toEqual([3]);
  });

  test("rejects elapsed actual values in approximate and range matchers", async () => {
    expect(
      await lint(
        [
          "const elapsed = Date.now() - Date.now();",
          "expect(elapsed).toBeCloseTo(100);",
          "expect(elapsed).toBeWithin(0, 100);",
        ].join("\n"),
      ),
    ).toEqual([2, 3]);
  });

  test("follows assertion imports, aliases, and modifiers for elapsed expected bounds", async () => {
    expect(
      await lint(
        [
          'import * as testing from "bun:test";',
          'import { expect as check } from "@playwright/test";',
          "const start = performance.now();",
          "const elapsed = performance.now() - start;",
          "const verify = check;",
          "testing.expect(100).not.toBeGreaterThan(elapsed);",
          "verify(100).resolves.toBeWithin(0, elapsed);",
          "check(100).rejects.toBeCloseTo(elapsed);",
        ].join("\n"),
      ),
    ).toEqual([6, 7, 8]);
  });

  test("accepts ordinary numeric bounds and shadowed expect for every timing matcher", async () => {
    expect(
      await lint(
        [
          "const elapsed = 10 - 5;",
          "expect(100).toBeLessThan(elapsed);",
          "expect(100).toBeLessThanOrEqual(elapsed);",
          "expect(100).toBeGreaterThan(elapsed);",
          "expect(100).toBeGreaterThanOrEqual(elapsed);",
          "expect(100).toBeCloseTo(elapsed);",
          "expect(100).toBeWithin(0, elapsed);",
          "expect(elapsed).toBeCloseTo(5);",
          "expect(elapsed).toBeWithin(0, 100);",
          "const localExpect = (expect) => {",
          "  const duration = Date.now() - Date.now();",
          "  expect(100).toBeLessThan(duration);",
          "  expect(100).toBeLessThanOrEqual(duration);",
          "  expect(100).toBeGreaterThan(duration);",
          "  expect(100).toBeGreaterThanOrEqual(duration);",
          "  expect(100).toBeCloseTo(duration);",
          "  expect(100).toBeWithin(0, duration);",
          "  expect(duration).toBeCloseTo(100);",
          "  expect(duration).toBeWithin(0, 100);",
          "};",
          "void localExpect;",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("follows clock, timestamp, elapsed, and expect aliases", async () => {
    expect(
      await lint(
        [
          'import { expect as check } from "bun:test";',
          "const { now: read } = globalThis.performance;",
          "const started = read();",
          "const startAlias = started;",
          "let ended; ended = read();",
          "const elapsed = ended - startAlias;",
          "const seconds = elapsed / 1000;",
          "const verify = check;",
          "verify(seconds).toBeLessThan(1);",
          "expect(new globalThis.Date() - new Date()).toBeGreaterThan(0);",
          "expect(Temporal.Now.instant() - Temporal.Now.instant()).toBeLessThan(1);",
        ].join("\n"),
      ),
    ).toEqual([9, 10, 11]);
  });

  test("tracks elapsed assertions through assigned destructured clock readers", async () => {
    expect(
      await lint(
        [
          "let read; ({ now: read } = Date);",
          "const start = read();",
          "expect(read() - start).toBeLessThan(100);",
          "let nested; ({ performance: { now: nested } } = globalThis);",
          "expect(nested() - nested()).toBeGreaterThan(0);",
          "const ratio = (read() - start) / (nested() - nested());",
        ].join("\n"),
      ),
    ).toEqual([3, 5, 6]);
  });

  test("follows numeric conversions of ambient Date values", async () => {
    expect(
      await lint(
        [
          "const start = new Date().getTime();",
          "const end = new Date();",
          "expect(end.valueOf() - start).toBeLessThan(100);",
          "expect(new Date(0).getTime() - new Date(0).getTime()).toBeLessThan(1);",
        ].join("\n"),
      ),
    ).toEqual([3]);
  });

  test("reports ratios of timings even outside assertions", async () => {
    expect(
      await lint(
        [
          "const start = Date.now();",
          "const first = Date.now() - start;",
          "const second = performance.now() - performance.now();",
          "const ratio = first / second;",
          "expect(first / second).toBeLessThan(2);",
          "const rawRatio = Date.now() / performance.now();",
          "const ordinaryDivision = first / 1000;",
          "void [ratio, rawRatio, ordinaryDivision];",
        ].join("\n"),
      ),
    ).toEqual([4, 5, 6]);
  });

  test("accepts shadowed clocks and expect, fixed dates, and ordinary assertions", async () => {
    expect(
      await lint(
        [
          "const elapsed = 10 - 5;",
          "expect(elapsed).toBeLessThan(100);",
          "expect(Date.now() - Date.now()).toBe(0);",
          "expect(new Date(0) - new Date(0)).toBeLessThan(1);",
          "const localClock = (performance) => expect(performance.now() - performance.now()).toBeLessThan(1);",
          "const localDate = (Date) => expect(Date.now() - Date.now()).toBeLessThan(1);",
          "const localGlobal = (globalThis) => expect(globalThis.Date.now() - globalThis.Date.now()).toBeLessThan(1);",
          "const localTemporal = (Temporal) => expect(Temporal.Now.instant() - Temporal.Now.instant()).toBeLessThan(1);",
          "const localExpect = (expect) => expect(Date.now() - Date.now()).toBeLessThan(1);",
          "const a = b; const b = a; expect(a - b).toBeLessThan(1);",
          "void [localClock, localDate, localGlobal, localTemporal, localExpect];",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("recognizes namespace and Playwright assertion imports", async () => {
    expect(
      await lint(
        [
          'import * as testing from "bun:test";',
          'import { expect as check } from "@playwright/test";',
          "testing.expect(Date.now() - Date.now()).toBeLessThan(100);",
          "check(Date.now() - Date.now()).toBeGreaterThan(0);",
        ].join("\n"),
      ),
    ).toEqual([3, 4]);
  });

  test("accepts deterministic test-kit clocks", async () => {
    expect(
      await lint(
        [
          'import { createTestClock } from "@stll/test-kit";',
          "const clock = createTestClock();",
          "const start = clock.now();",
          "expect(clock.now() - start).toBeLessThan(100);",
          "const ratio = clock.now() / clock.now();",
          "void ratio;",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("requires a reason for same-line and previous-line escapes", async () => {
    expect(
      await lintSingleRule(
        RULE,
        [
          "const start = performance.now();",
          "// kit-allow: exercising an external clock contract",
          ELAPSED_ASSERTION,
          `${ELAPSED_ASSERTION} // kit-allow: external clock contract`,
          "// kit-allow:",
          ELAPSED_ASSERTION,
          `${ELAPSED_ASSERTION} // kit-allow:`,
        ].join("\n"),
        {
          sourcePath: "x.test.ts",
          settings: { testDeterminismBaseline: { "x.test.ts": 2 } },
        },
      ),
    ).toEqual([6, 7]);
  });

  test("limits checks to test files and exempts the test-kit owner", async () => {
    const source = "expect(Date.now() - Date.now()).toBeLessThan(100);";
    expect(await lintSingleRule(RULE, source, { sourcePath: "x.ts" })).toEqual(
      [],
    );
    expect(
      await lintSingleRule(RULE, source, {
        sourcePath: "packages/test-kit/clock.test.ts",
      }),
    ).toEqual([]);
    expect(
      await lintSingleRule(RULE, source, { sourcePath: "x.property.test.ts" }),
    ).toEqual([1]);
    expect(
      await lintSingleRule(RULE, source, { sourcePath: "x.spec.ts" }),
    ).toEqual([1]);
  });

  test("enforces exact, over, stale, and escaped baseline counts", async () => {
    const options = {
      sourcePath: "x.test.ts",
      cwd: "scratch",
      settings: { testDeterminismBaseline: { "x.test.ts": 1 } },
    } as const;
    const assertion = "expect(Date.now() - Date.now()).toBeLessThan(100);";
    expect(await lintSingleRule(RULE, assertion, options)).toEqual([]);
    expect(
      await lintSingleRule(RULE, `${assertion}\n${assertion}`, options),
    ).toEqual([2]);
    expect(await lintSingleRule(RULE, "const work = 1;", options)).toEqual([1]);
    expect(
      await lintSingleRule(
        RULE,
        `// kit-allow: external clock contract\n${assertion}`,
        options,
      ),
    ).toEqual([]);
    expect(
      await lintSingleRule(
        RULE,
        `// kit-allow: external clock contract\n${assertion}\n${assertion}`,
        options,
      ),
    ).toEqual([3]);
  });

  test("escapes consume baseline slots regardless of source order", async () => {
    const plain = "expect(Date.now() - Date.now()).toBeLessThan(100);";
    const escaped = `${plain} // kit-allow: external clock boundary`;
    const options = {
      sourcePath: "x.test.ts",
      settings: { testDeterminismBaseline: { "x.test.ts": 1 } },
    };
    expect(
      await lintSingleRule(RULE, `${plain}\n\n${escaped}`, options),
    ).toEqual([1]);
    expect(
      await lintSingleRule(RULE, `${escaped}\n\n${plain}`, options),
    ).toEqual([3]);
    expect(
      await lintSingleRule(RULE, `${escaped}\n\n${escaped}`, options),
    ).toHaveLength(1);
    expect(await lintSingleRule(RULE, escaped, options)).toEqual([]);
    expect(
      await lintSingleRule(RULE, escaped, {
        ...options,
        settings: { testDeterminismBaseline: { "x.test.ts": 0 } },
      }),
    ).toEqual([1]);
    expect(
      await lintSingleRule(RULE, `${escaped}\n\n${plain}`, {
        ...options,
        settings: {
          testDeterminismBaseline: { "x.test.ts": 1 },
          testDeterminismCensus: true,
        },
      }),
    ).toEqual([1, 3]);
  });

  test("the planted fixture fails when its suppression is removed", async () => {
    const fixture = readFileSync(
      path.join(
        import.meta.dirname,
        "../__fixtures__/no-wallclock-assertions-in-tests.fixture.test.ts",
      ),
      "utf-8",
    ).replaceAll(/^\/\/ oxlint-disable-next-line .*\n/gmu, "");
    expect(await lint(fixture)).toEqual([6]);
  });
});

test("detects unary Date conversion, soft assertions and assigned assertion aliases", async () => {
  expect(
    await lint(
      [
        'import { expect } from "@playwright/test";',
        "expect(+new Date() - +new Date()).toBeLessThan(100);",
        "expect.soft(Date.now() - Date.now()).toBeLessThan(100);",
        "let check; check = expect;",
        "check(Date.now() - Date.now()).toBeLessThan(100);",
        "expect(+new Date(0) - +new Date(0)).toBeLessThan(100);",
        "const local = (expect) => expect.soft(Date.now() - Date.now()).toBeLessThan(100);",
      ].join("\n"),
    ),
  ).toEqual([2, 3, 5]);
});

test.each(["<", "<=", ">", ">=", "===", "!=="])(
  "detects Boolean elapsed comparisons using %s",
  async (operator) => {
    expect(
      await lint(
        [
          "const elapsed = Date.now() - Date.now();",
          `expect(elapsed ${operator} 100).toBe(true);`,
          `expect(100 ${operator} elapsed).not.toBe(false);`,
          `expect(5 ${operator} 100).toBe(true);`,
          `const compare = (expect) => expect(elapsed ${operator} 100).toBe(true);`,
        ].join("\n"),
      ),
    ).toEqual([2, 3]);
  },
);

test("rejects a value checked against a wall-clock read taken in place", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "declare const cooldownUntil: number;",
        "expect(cooldownUntil).toBeGreaterThan(",
        "  Temporal.Now.instant().epochMilliseconds,",
        ");",
        "expect(cooldownUntil).toBeGreaterThanOrEqual(Date.now());",
        "expect(cooldownUntil).toBeGreaterThan(new Date().getTime() + 1);",
        "expect(cooldownUntil).toBeGreaterThan(performance.now());",
        "expect(cooldownUntil).not.toBeGreaterThan(Date.now());",
        "expect(cooldownUntil).toBeLessThan(Date.now());",
      ].join("\n"),
    ),
  ).toEqual([3, 6, 7, 8]);
});

test("accepts an instant captured before the work, or a pinned clock", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "declare const cooldownUntil: number;",
        "const before = Temporal.Now.instant().epochMilliseconds;",
        "let clock = Temporal.Now.instant().epochMilliseconds;",
        "expect(cooldownUntil).toBeGreaterThan(before);",
        "expect(cooldownUntil).toBeGreaterThan(clock);",
        "expect(cooldownUntil).toBeGreaterThan(new Date(0).getTime());",
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("follows an elapsed time carried in a returned object's property", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "const measured = async (run: () => Promise<void>) => {",
        "  const started = performance.now();",
        "  await run();",
        "  return { statements: 3, elapsedMs: performance.now() - started };",
        "};",
        "const timing = { tookMs: 0 };",
        "const begun = Date.now();",
        "timing.tookMs = Date.now() - begun;",
        "const read = await measured(async () => {});",
        "expect(read.elapsedMs).toBeLessThan(1500);",
        "expect(1500 > read.elapsedMs).toBe(true);",
        "expect(timing.tookMs).toBeLessThanOrEqual(100);",
        "expect(read.statements).toBeLessThanOrEqual(15);",
      ].join("\n"),
    ),
  ).toEqual([11, 12, 13]);
});

test("follows an elapsed property through aliases, arithmetic, ratios, static keys and copies", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "const started = performance.now();",
        "const read = { elapsedMs: performance.now() - started };",
        "const other = { elapsedMs: performance.now() - started };",
        "const ms = read.elapsedMs;",
        "expect(ms).toBeLessThan(1500);",
        "expect(read.elapsedMs / 1000).toBeLessThan(2);",
        'expect(read["elapsedMs"]).toBeLessThan(1500);',
        "const summary = { totalMs: read.elapsedMs + 1 };",
        "expect(summary.totalMs).toBeLessThan(1500);",
        "const ratio = other.elapsedMs / read.elapsedMs;",
      ].join("\n"),
    ),
  ).toEqual([6, 7, 8, 10, 11]);
});

test("ignores properties no elapsed time is assigned to", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "const fixture = { elapsedMs: 40, budget: { elapsedMs: 50 } };",
        "expect(fixture.elapsedMs).toBeLessThan(fixture.budget.elapsedMs);",
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("a destructuring pattern reads a property, it never marks one elapsed", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "declare const record: { count: number };",
        "declare const other: { count: number };",
        "const started = performance.now();",
        "let elapsed = performance.now() - started;",
        "({ count: elapsed } = record);",
        "expect(other.count).toBeLessThan(10);",
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("keeps elapsed property names to the file that assigns them", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "const started = performance.now();",
        "const r = { elapsedMs: performance.now() - started };",
        "expect(r.elapsedMs).toBeLessThan(10);",
      ].join("\n"),
    ),
  ).toEqual([4]);
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "declare const r: { elapsedMs: number };",
        "expect(r.elapsedMs).toBeLessThan(10);",
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("reads a Temporal epoch property as an instant", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "const start = Temporal.Now.instant().epochMilliseconds;",
        "expect(Temporal.Now.instant().epochMilliseconds - start).toBeLessThan(100);",
      ].join("\n"),
    ),
  ).toEqual([3]);
});

test.each(["@stll/time", "temporal-polyfill/full"])(
  "reads Temporal imported from %s as the wall clock",
  async (source) => {
    expect(
      await lint(
        [
          'import { expect } from "bun:test";',
          `import { Temporal } from "${source}";`,
          "declare const cooldownUntil: number;",
          "const clock = Temporal.Now.instant().epochMilliseconds;",
          "expect(cooldownUntil).toBeGreaterThan(Temporal.Now.instant().epochMilliseconds);",
          "expect(cooldownUntil).toBeGreaterThan(clock);",
        ].join("\n"),
      ),
    ).toEqual([5]);
  },
);

test("rejects the age of, or time left to, a stored date read against the clock", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "declare const data: { recordedAt: string; expiresAt: string };",
        "const now = Date.now();",
        "const recorded = new Date(data.recordedAt).getTime();",
        "const age = now - recorded;",
        "expect(age).toBeLessThan(90 * 86_400_000);",
        "expect(Date.now() - Date.parse(data.recordedAt)).toBeLessThan(1);",
        "expect(Date.UTC(2027, 0, 1) - Date.now()).toBeGreaterThan(0);",
        "expect(+new Date(data.expiresAt) - now > 0).toBe(true);",
        "const deadline = new Date(data.expiresAt).getTime() + 1000;",
        "expect(deadline - Temporal.Now.instant().epochMilliseconds).toBeGreaterThan(0);",
      ].join("\n"),
    ),
  ).toEqual([6, 7, 8, 9, 11]);
});

test("accepts differences between dates, shifted dates, and a shadowed Date", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "declare const data: { from: string; to: string };",
        "const from = new Date(data.from).getTime();",
        "expect(new Date(data.to).getTime() - from).toBeLessThan(86_400_000);",
        "expect(Date.parse(data.to) - Date.parse(data.from)).toBeGreaterThan(0);",
        "expect(from + 1000).toBeGreaterThan(from);",
        "const local = (Date) => expect(Date.now() - new Date(1).getTime()).toBeLessThan(1);",
        "void local;",
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("rejects a stored date's deadline against the clock and Temporal date reads", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        'import { Temporal } from "@stll/time";',
        "declare const data: { recordedAt: string; expiresAt: string };",
        "const NINETY_DAYS = 90 * 86_400_000;",
        "expect(Date.now()).toBeLessThan(Date.parse(data.recordedAt) + NINETY_DAYS);",
        "expect(Date.parse(data.recordedAt) + NINETY_DAYS > Date.now()).toBe(true);",
        "const recorded = Temporal.Instant.from(data.recordedAt);",
        "expect(Temporal.Now.instant().epochMilliseconds - recorded.epochMilliseconds).toBeLessThan(NINETY_DAYS);",
        "const requestedAt = Date.now();",
        "expect(Date.parse(data.expiresAt)).toBeGreaterThanOrEqual(requestedAt + 300_000);",
        "expect(Temporal.Instant.from(data.expiresAt).epochMilliseconds - recorded.epochMilliseconds).toBeGreaterThan(0);",
      ].join("\n"),
    ),
  ).toEqual([5, 6, 8]);
});

test("reads a date built from a deadline as that deadline", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "declare const data: { expiresAt: string };",
        "const deadline = Date.parse(data.expiresAt) + 1000;",
        "expect(Date.now()).toBeLessThan(deadline);",
        "expect(Date.now()).toBeLessThan(new Date(deadline).getTime());",
      ].join("\n"),
    ),
  ).toEqual([4, 5]);
});

test("reads a date built from a clock read as that clock read", async () => {
  expect(
    await lint(
      [
        'import { expect } from "bun:test";',
        "declare const issuedAt: number;",
        "const startedAt = new Date(Date.now()).getTime();",
        "expect(issuedAt).toBeGreaterThanOrEqual(startedAt);",
        "expect(Date.now() - startedAt).toBeLessThan(100);",
      ].join("\n"),
    ),
  ).toEqual([5]);
});
