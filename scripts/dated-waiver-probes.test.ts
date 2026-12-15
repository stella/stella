import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { formattedAtRepositoryPath } from "../packages/scripts/src/generated-artifact-format";
import { parseSource } from "../packages/scripts/src/syntax-tree";
import {
  AUTOMATIC_REMOVAL_ALLOWED,
  createDocumentationPhase,
  createProbeBudget,
  DOC_PHASE_BUDGET_MS,
  DOC_PROBE_TIMEOUT_MS,
  PROBE_PHASE_BUDGET_MS,
  PROBE_TIMEOUT_MS,
  probeDocUrl,
  type ProbeResult,
  removeWaiver,
  runWaiverProbe,
  timedOutSample,
} from "./dated-waiver-probes";
import {
  type DatedWaiver,
  readTestQuarantines,
  ZERO_AGE_OVERRIDE,
} from "./dated-waivers";
import {
  type QuarantineEntry,
  serializeRegistry,
} from "./flaky-test-quarantine";

const waiver = (
  kind: DatedWaiver["kind"],
  source: string,
  id = "package",
): DatedWaiver => ({
  kind,
  source,
  id,
  line: 2,
  expiresAt: "2026-10-05T00:00:00.000Z",
  probe: {
    command: [
      "bun",
      "scripts/dated-waiver-probes.ts",
      "--doc-url",
      "https://example.com/llms.txt",
    ],
    attempts: 3,
  },
});
const reader = (sources: Readonly<Record<string, string>>) => (file: string) =>
  sources[file] ?? "";

test("green needs every stress sample and one red remains red without early exit", async () => {
  for (const attempts of [3, 20]) {
    for (const redAt of [-1, 0, attempts - 1]) {
      let calls = 0;
      const entry = {
        ...waiver("dependency-audit", "baseline.json"),
        probe: { command: ["bun", "run", "security:audit"], attempts },
      };
      const evidence = await runWaiverProbe(entry, {
        run: async () => ({
          passed: calls++ !== redAt,
          output: "private failure",
        }),
      });
      expect(calls).toBe(attempts);
      expect(evidence.status).toBe(redAt === -1 ? "green" : "red");
      expect(evidence.passed).toBe(redAt === -1 ? attempts : attempts - 1);
      expect(evidence.output).toBe(
        redAt === -1 ? "" : "Sample 1:\nprivate failure",
      );
    }
  }
});
test("network errors and absent canonical URLs fail closed without sensitive messages", async () => {
  for (const status of [200, 404, 429, 500]) {
    expect(
      (
        await probeDocUrl(
          "https://example.com/llms.txt",
          async () => new Response("", { status }),
        )
      ).passed,
    ).toBe(status === 200);
  }
  expect((await probeDocUrl("", async () => new Response(""))).passed).toBe(
    false,
  );
  expect(
    (
      await probeDocUrl("https://example.com/llms.txt", async () => {
        throw new TypeError("sensitive details");
      })
    ).output,
  ).toBe("Documentation endpoint request failed.");
});
test("AST docs edits preserve comments, unrelated objects, separators and remaining dates", () => {
  for (const separator of [",", " /* retained, */ ,", " // retained\n,"]) {
    const source = `export const DOC_SOURCES = { existing: { dependencies: ["other"], url: "https://other.com/llms.txt" } /* registry comment */ } as const;\nexport const DOC_SOURCE_EXCLUSIONS = [].concat({ dependency: "package", expiresAt: "2026-10-05T00:00:00.000Z" }${separator}{ dependency: "other", expiresAt: "2026-10-06T00:00:00.000Z" });\nconst unrelated = { dependency: "package" };`;
    const changed =
      removeWaiver(
        waiver("no-llms-txt", ".claude/mcp/doc-sources.ts"),
        reader({ ".claude/mcp/doc-sources.ts": source }),
      ).at(0)?.after ?? "";
    expect(changed).toContain('const unrelated = { dependency: "package" }');
    expect(changed).toContain("registry comment");
    expect(changed).toContain('expiresAt: "2026-10-06T00:00:00.000Z"');
    expect(changed).not.toContain('expiresAt: "2026-10-05T00:00:00.000Z"');
    expect(changed).toContain('url: "https://example.com/llms.txt"');
    expect(parseSource("doc-sources.ts", changed).program.type).toBe("Program");
  }
  expect(() =>
    removeWaiver(
      waiver("no-llms-txt", ".claude/mcp/doc-sources.ts"),
      reader({ ".claude/mcp/doc-sources.ts": "const broken = {" }),
    ),
  ).toThrow("does not parse");
});
test("release-age and audit removals retain every other date and never write later dates", () => {
  const fixtures = [
    {
      entry: waiver("release-age-exclusion", "bunfig.toml"),
      content:
        '[install]\n "package", # quarantine-expires: 2026-10-05T00:00:00.000Z\n "other", # quarantine-expires: 2026-10-06T00:00:00.000Z',
      retained: "2026-10-06T00:00:00.000Z",
    },
    {
      entry: waiver("dependency-audit", "baseline.json"),
      content:
        '{"accepted":[{"id":"package","expiresOn":"2026-10-05"},{"id":"other","expiresOn":"2026-10-06"}]}',
      retained: "2026-10-06",
    },
    {
      entry: waiver(
        "release-age-exception",
        "docker-compose.yml",
        "command: bun install --minimum-release-age 0",
      ),
      content:
        "command: bun install --minimum-release-age 0\n# release-age-quarantine-exception: 2026-10-05T00:00:00.000Z\n# retained: 2026-10-06T00:00:00.000Z",
      retained: "2026-10-06T00:00:00.000Z",
    },
  ];
  for (const { entry, content, retained } of fixtures) {
    const changed =
      removeWaiver(entry, reader({ [entry.source]: content })).at(0)?.after ??
      "";
    expect(changed).toContain(retained);
    expect(changed).not.toContain("2026-10-05");
    expect(changed).not.toContain("--minimum-release-age 0");
    const originalDates = new Set(content.match(/\d{4}-\d{2}-\d{2}/gu));
    for (const date of changed.match(/\d{4}-\d{2}-\d{2}/gu) ?? []) {
      expect(originalDates.has(date)).toBe(true);
    }
  }
  expect(() =>
    removeWaiver(
      waiver("dependency-audit", "baseline.json"),
      reader({
        "baseline.json": '{"accepted":[{"id":"package"},{"id":"package"}]}',
      }),
    ),
  ).toThrow("not unique");
});
test("suppression removal deletes the waiver and only its anchored directive rule", () => {
  const entry = {
    ...waiver(
      "suppression-waiver",
      "scripts/suppression-waivers.json",
      "SW-0001",
    ),
    expiresAt: "2026-10-05",
  };
  const source =
    "// eslint-disable-next-line require-search-scope/require-search-scope, other/rule -- retained reason\nexport const example = () => 1;\n// eslint-disable-next-line require-search-scope/require-search-scope -- different owner\nexport const unrelated = () => 2;";
  const ledger = JSON.stringify({
    waivers: [
      {
        id: "SW-0001",
        kind: "temporary",
        rule: "require-search-scope/require-search-scope",
        file: "example.ts",
        symbol: "example",
        count: 1,
        reason: "fixture",
        evidence: "example.test.ts",
        expires: "2026-10-05",
      },
    ],
  });
  const changed = removeWaiver(
    entry,
    reader({ [entry.source]: ledger, "example.ts": source }),
  );
  expect(changed.find(({ source: file }) => file === entry.source)?.after).toBe(
    '{\n  "waivers": []\n}\n',
  );
  expect(
    changed.find(({ source: file }) => file === "example.ts")?.after,
  ).toContain("// eslint-disable-next-line other/rule -- retained reason");
  expect(
    changed.find(({ source: file }) => file === "example.ts")?.after,
  ).toContain("require-search-scope/require-search-scope -- different owner");
  expect(
    changed.flatMap(({ after }) => after.match(/\d{4}-\d{2}-\d{2}/gu) ?? []),
  ).toEqual([]);
});
test("removing a test quarantine unmasks only its exact dated test and removes its deadline", () => {
  const source =
    '// test-quarantine-expires: 2026-10-05T00:00:00.000Z\ntest.skip("case", () => {});\ntest.skip("other", () => {});';
  const entry = readTestQuarantines({ "a.test.ts": source }).at(0);
  if (!entry) {
    throw new TypeError("fixture quarantine missing");
  }
  const changed =
    removeWaiver(entry, reader({ "a.test.ts": source })).at(0)?.after ?? "";
  expect(changed).toContain('test("case",');
  expect(changed).toContain('test.skip("other",');
  expect(readTestQuarantines({ "a.test.ts": changed })).toEqual([]);
  expect(changed).not.toMatch(/\d{4}-\d{2}-\d{2}/u);
});

test("command launch failures answer nothing for all N samples", async () => {
  let launches = 0;
  const evidence = await runWaiverProbe(
    waiver("dependency-audit", "baseline.json"),
    {
      run: async () => {
        launches += 1;
        throw new TypeError("missing executable; private details");
      },
    },
  );
  expect(launches).toBe(3);
  expect(evidence.status).toBe("unanswered");
  expect(evidence.passed).toBe(0);
  expect(evidence.output).toContain("Failed to execute probe command.");
  expect(evidence.output).not.toContain("private details");
});

test("a green test requires exactly one named passing selected receipt", async () => {
  for (const [output, expected] of [
    ["0 pass\n0 fail", "red"],
    ["1 pass\n0 skip\n0 fail", "red"],
    [
      "(pass) package [0.10ms]\n(skip) unrelated\n1 pass\n1 skip\n0 fail",
      "green",
    ],
    [
      "(pass) group > package [0.10ms]\n(skip) group > unrelated\n1 pass\n1 skip\n0 fail",
      "green",
    ],
    ["(skip) package\n(pass) other [0.10ms]\n1 pass\n1 skip\n0 fail", "red"],
    ["(pass) package [0.10ms]\n(pass) package [0.20ms]\n2 pass\n0 fail", "red"],
    ["\u001b[32m(pass)\u001b[0m package [0.10ms]\n1 pass\n0 fail", "green"],
  ] as const) {
    const evidence = await runWaiverProbe(
      waiver("quarantined-test", "a.test.ts"),
      {
        run: async () => ({ passed: true, output }),
      },
    );
    expect(evidence.status).toBe(expected);
  }
});

test("a flaky-test quarantine probe passes only on its full test name", async () => {
  const id = "packages/example/src/a.test.ts::group > case";
  for (const [output, expected] of [
    ["(pass) group > case [0.10ms]\n1 pass\n0 fail", "green"],
    ["(pass) other > case [0.10ms]\n1 pass\n0 fail", "red"],
    ["(pass) case [0.10ms]\n1 pass\n0 fail", "red"],
    ["(fail) group > case [0.10ms]\n0 pass\n1 fail", "red"],
  ] as const) {
    const evidence = await runWaiverProbe(
      waiver("flaky-test-quarantine", "scripts/flaky-test-quarantine.json", id),
      { run: async () => ({ passed: true, output }) },
    );
    expect(evidence.status).toBe(expected);
  }
});

test("flaky-test quarantine removal drops only the probed entry", () => {
  const entry = (id: string, expires: string): QuarantineEntry => ({
    id,
    owner: "octocat",
    reason: "Fails intermittently.",
    created: "2026-10-01",
    expires,
  });
  const kept = entry("packages/example/src/a.test.ts::kept", "2026-10-06");
  const probed = entry("packages/example/src/b.test.ts::probed", "2026-10-05");
  const source = serializeRegistry({ entries: [kept, probed] });
  const target = {
    ...waiver(
      "flaky-test-quarantine",
      "scripts/flaky-test-quarantine.json",
      probed.id,
    ),
    expiresAt: probed.expires,
  };
  expect(
    removeWaiver(target, reader({ [target.source]: source })).at(0)?.after,
  ).toBe(serializeRegistry({ entries: [kept] }));
  expect(() =>
    removeWaiver(
      { ...target, expiresAt: "2026-10-04" },
      reader({ [target.source]: source }),
    ),
  ).toThrow("Flaky-test quarantine anchor missing");
});

test("real Bun filtered receipts accept only the selected passing declaration", async () => {
  const directory = mkdtempSync(
    path.join(tmpdir(), "dated-waiver-bun-receipt-"),
  );
  const source = path.join(directory, "receipt.test.ts");
  const selected =
    '// test-quarantine-expires: 2026-10-05T00:00:00.000Z\ntest.skip("selected", () => expect(1).toBe(1));';
  const neighbor = 'test("neighbor", () => expect(2).toBe(2));';
  const cases = [
    {
      contents: `${selected}\n${neighbor}`,
      status: "green",
      receipt: "filtered out",
    },
    {
      contents: `${selected}\ntest.skip("selected neighbor", () => expect(2).toBe(2));`,
      status: "green",
      receipt: "(skip) selected neighbor",
    },
    {
      contents: `describe("group", () => {\n${selected}\n${neighbor}\n});`,
      status: "green",
      receipt: "filtered out",
    },
    {
      contents: `describe.skip("group", () => {\n${selected}\n});\n${neighbor}`,
      status: "red",
      receipt: "(skip) group > selected",
    },
    {
      contents: `${selected}\ntest("selected", () => expect(3).toBe(3));\n${neighbor}`,
      status: "red",
      receipt: "filtered out",
    },
  ] as const;
  try {
    for (const fixture of cases) {
      writeFileSync(
        source,
        `import { describe, expect, test } from "bun:test";\n${fixture.contents}\n`,
      );
      const entry = readTestQuarantines({
        [source]: readFileSync(source, "utf-8"),
      }).at(0);
      if (!entry) {
        throw new TypeError("Fixture quarantine missing");
      }
      for (const change of removeWaiver(entry, (file) =>
        readFileSync(file, "utf-8"),
      )) {
        writeFileSync(change.source, change.after);
      }
      // One real sample proves receipt classification; the stress-count matrix
      // separately verifies every production attempt is collected.
      const sample = {
        ...entry,
        probe: { command: entry.probe.command, attempts: 1 },
      };
      let captured = "";
      const evidence = await runWaiverProbe(sample, {
        run: async (command) => {
          const result = Bun.spawnSync([...command], {
            cwd: directory,
            stdout: "pipe",
            stderr: "pipe",
            // Mirror the production allowlist: an inherited agent environment
            // makes Bun hide the per-test receipts this probe reads.
            env: {
              PATH: process.env["PATH"],
              HOME: process.env["HOME"],
              TMPDIR: process.env["TMPDIR"],
              FORCE_COLOR: "0",
            },
            timeout: 30_000,
          });
          captured = result.stdout.toString() + result.stderr.toString();
          return { passed: result.exitCode === 0, output: captured };
        },
      });
      expect(captured).toContain(fixture.receipt);
      expect(evidence.status).toBe(fixture.status);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("equal test deadlines remove only the matching declaration's marker", () => {
  const source =
    '// test-quarantine-expires: 2026-10-05T00:00:00.000Z\ntest.skip("first", () => {});\n// test-quarantine-expires: 2026-10-05T00:00:00.000Z\ntest.skip("second", () => {});';
  const entries = readTestQuarantines({ "a.test.ts": source });
  const second = entries.find(({ id }) => id === "second");
  if (!second) {
    throw new TypeError("fixture quarantine missing");
  }
  const changed =
    removeWaiver(second, reader({ "a.test.ts": source })).at(0)?.after ?? "";
  expect(
    readTestQuarantines({ "a.test.ts": changed }).map(({ id }) => id),
  ).toEqual(["first"]);
  expect(changed).toContain('test("second",');
});

test("suppression removal reads only listed relative paths", () => {
  const entry = {
    ...waiver(
      "suppression-waiver",
      "scripts/suppression-waivers.json",
      "SW-0001",
    ),
    expiresAt: "2026-10-05",
  };
  const files = new Map([
    [
      entry.source,
      JSON.stringify({
        waivers: [
          {
            id: entry.id,
            kind: "temporary",
            rule: "require-search-scope/require-search-scope",
            file: "example.ts",
            symbol: "example",
            count: 1,
            reason: "fixture",
            evidence: "example.test.ts",
            expires: entry.expiresAt,
          },
        ],
      }),
    ],
    [
      "example.ts",
      "// eslint-disable-next-line require-search-scope/require-search-scope -- fixture invariant\nexport const example = () => 1;",
    ],
  ]);
  const reads: string[] = [];
  const changes = removeWaiver(entry, (file) => {
    reads.push(file);
    const contents = files.get(file);
    if (contents === undefined) {
      throw new TypeError("Unlisted fixture file");
    }
    return contents;
  });
  expect(reads).toEqual([...files.keys()]);
  expect(changes.map(({ source }) => source)).toEqual([...files.keys()]);
});

test("twenty sequential command timeouts fit one global phase deadline and answer nothing", async () => {
  let elapsed = 0;
  const budget = createProbeBudget({ attempts: 20, now: () => elapsed });
  const timeouts: number[] = [];
  const entry = {
    ...waiver("dependency-audit", "baseline.json"),
    probe: { command: ["bun", "run", "security:audit"], attempts: 20 },
  };
  const evidence = await runWaiverProbe(entry, {
    run: async (command) =>
      budget.run(command, async ({ timeoutMs }) => {
        timeouts.push(timeoutMs);
        elapsed += timeoutMs;
        return {
          passed: false,
          output: `Probe timed out after ${timeoutMs}ms.`,
        };
      }),
  });
  expect(timeouts).toHaveLength(20);
  expect(evidence.status).toBe("unanswered");
  expect(evidence.attempts).toBe(20);
  expect(evidence.passed).toBe(0);
  expect(evidence.output).toContain("Probe timed out");
  expect(elapsed).toBeLessThanOrEqual(PROBE_PHASE_BUDGET_MS);
  expect(Math.max(...timeouts)).toBeLessThanOrEqual(PROBE_TIMEOUT_MS);
});

test("an exhausted shared phase records every later sample without launching commands", async () => {
  let clock = 0;
  const budget = createProbeBudget({ attempts: 6, now: () => clock });
  clock = PROBE_PHASE_BUDGET_MS;
  let launches = 0;
  const execute = async () => {
    launches += 1;
    return { passed: true, output: "" };
  };
  for (const id of ["first", "later"]) {
    const evidence = await runWaiverProbe(
      waiver("dependency-audit", "baseline.json", id),
      { run: async (command) => budget.run(command, execute) },
    );
    expect(evidence.status).toBe("unanswered");
    expect(evidence.attempts).toBe(3);
    expect(evidence.passed).toBe(0);
    expect(
      evidence.output.match(
        /Probe phase budget exhausted; no command was launched\./gu,
      ),
    ).toHaveLength(3);
  }
  expect(launches).toBe(0);
});

test("preparation consumes the existing deadline and fast probes release time to later samples", async () => {
  let clock = 0;
  const budget = createProbeBudget({ attempts: 20, now: () => clock });
  clock += 5 * 60_000;
  const timeouts: number[] = [];
  const execute = async ({ timeoutMs }: { timeoutMs: number }) => {
    timeouts.push(timeoutMs);
    clock += 1000;
    return { passed: true, output: "" };
  };
  const first = await budget.run(["bun", "probe"], execute);
  const later = await budget.run(["bun", "probe"], execute);
  expect(first.passed).toBe(true);
  expect(later.passed).toBe(true);
  expect(timeouts.at(0)).toBe(
    Math.floor((PROBE_PHASE_BUDGET_MS - 5 * 60_000) / 20),
  );
  expect(timeouts.at(1)).toBe(
    Math.floor((PROBE_PHASE_BUDGET_MS - 5 * 60_000 - 1000) / 19),
  );
  expect(timeouts.at(1)).toBeGreaterThan(timeouts.at(0) ?? 0);
  clock += PROBE_PHASE_BUDGET_MS;
  const exhausted = await budget.run(["bun", "probe"], execute);
  expect(exhausted).toEqual({
    passed: false,
    answered: false,
    output: "Probe phase budget exhausted; no command was launched.",
  });
  expect(timeouts).toHaveLength(2);
});

test("individual commands keep the ten minute ceiling and attempt inventory cannot be exceeded", async () => {
  const budget = createProbeBudget({ attempts: 1, now: () => 0 });
  const timeouts: number[] = [];
  const execute = async ({ timeoutMs }: { timeoutMs: number }) => {
    timeouts.push(timeoutMs);
    return { passed: true, output: "" };
  };
  expect((await budget.run(["bun", "probe"], execute)).passed).toBe(true);
  expect((await budget.run(["bun", "probe"], execute)).passed).toBe(false);
  expect(timeouts).toEqual([PROBE_TIMEOUT_MS]);
  for (const attempts of [-1, 0.5, Number.NaN]) {
    expect(() => createProbeBudget({ attempts })).toThrow(
      "nonnegative integer attempt count",
    );
  }
});

test("a command past the ceiling failed; one cut off before it did not answer", () => {
  expect(timedOutSample(PROBE_TIMEOUT_MS, "slow")).toEqual({
    passed: false,
    output: "slow",
  });
  expect(timedOutSample(PROBE_TIMEOUT_MS - 1, "cut")).toEqual({
    passed: false,
    answered: false,
    output: "cut",
  });
});

test("the documentation phase ends however many probes hang", async () => {
  let clock = 0;
  const phase = createDocumentationPhase({ now: () => clock });
  const timeouts: number[] = [];
  const samples: ProbeResult[] = [];
  const hang = async ({ timeoutMs }: { timeoutMs: number }) => {
    timeouts.push(timeoutMs);
    clock += timeoutMs;
    return { passed: false, output: "slow" };
  };
  for (let index = 0; index < 150; index += 1) {
    samples.push(await phase.run(["bun", "probe"], hang));
  }
  expect(clock).toBe(DOC_PHASE_BUDGET_MS);
  expect(Math.max(...timeouts)).toBe(DOC_PROBE_TIMEOUT_MS);
  expect(samples.slice(timeouts.length)).toEqual(
    Array.from({ length: samples.length - timeouts.length }, () => ({
      passed: false,
      answered: false,
      output: "Probe phase budget exhausted; no command was launched.",
    })),
  );
});

test("one failed sample outweighs any number that did not answer", async () => {
  const samples: ProbeResult[] = [
    { passed: true, output: "" },
    { passed: false, answered: false, output: "cut" },
    { passed: false, output: "failed" },
  ];
  const probe = async (order: readonly number[]) => {
    const results = order.flatMap((index) => samples[index] ?? []);
    return await runWaiverProbe(waiver("dependency-audit", "baseline.json"), {
      run: async () => results.shift() ?? { passed: true, output: "" },
    });
  };
  expect((await probe([0, 1, 2])).status).toBe("red");
  expect((await probe([2, 1, 1])).status).toBe("red");
  expect((await probe([0, 1, 0])).status).toBe("unanswered");
  expect((await probe([0, 0, 0])).status).toBe("green");
});

test("a completed command cannot report green after consuming its entire allocation", async () => {
  let clock = 0;
  const budget = createProbeBudget({ attempts: 3, now: () => clock });
  const result = await budget.run(["bun", "probe"], async ({ timeoutMs }) => {
    clock += timeoutMs + 1;
    return { passed: true, output: "completed command output" };
  });
  expect(result.passed).toBe(false);
  expect(result.output).toContain("Probe timed out after");
  expect(result.output).toContain("completed command output");
  const empty = createProbeBudget({ attempts: 0, now: () => clock });
  let launched = false;
  expect(
    (
      await empty.run(["bun", "probe"], async () => {
        launched = true;
        return { passed: true, output: "" };
      })
    ).passed,
  ).toBe(false);
  expect(launched).toBe(false);
});

test("a first-line release-age marker has no preceding command anchor", () => {
  const entry = {
    ...waiver("release-age-exception", "docker-compose.yml"),
    line: 1,
  };
  const contents = `# release-age-quarantine-exception: ${entry.expiresAt}`;
  expect(() =>
    removeWaiver(entry, reader({ [entry.source]: contents })),
  ).toThrow("Release-age exception anchor missing");
});

test("release-age exception removal requires an integral line within its owner", () => {
  const entry = waiver(
    "release-age-exception",
    "docker-compose.yml",
    "command: bun install --minimum-release-age 0",
  );
  const contents = `command: bun install --minimum-release-age 0\n# release-age-quarantine-exception: ${entry.expiresAt}`;
  for (const line of [
    -1,
    0,
    1,
    2.5,
    3,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    expect(() =>
      removeWaiver({ ...entry, line }, reader({ [entry.source]: contents })),
    ).toThrow("Release-age exception anchor missing");
  }
  expect(
    removeWaiver(entry, reader({ [entry.source]: contents })).at(0)?.after,
  ).toBe("command: bun install\n");
  expect(() =>
    removeWaiver(
      {
        ...entry,
        id: "command: bun install --production --minimum-release-age 0",
      },
      reader({ [entry.source]: contents }),
    ),
  ).toThrow("Release-age exception anchor missing");
});

test.each([
  "bun install --minimum-release-age  0",
  "bun install --minimum-release-age\t0",
  "bun install --minimum-release-age=0 --frozen-lockfile",
])("a zero-age override spelled %j is inventoried and removed", (command) => {
  expect(ZERO_AGE_OVERRIDE.test(` ${command}`)).toBe(true);
  const entry = waiver(
    "release-age-exception",
    "docker-compose.yml",
    `command: ${command}`,
  );
  const content = `command: ${command}\n# release-age-quarantine-exception: 2026-10-05T00:00:00.000Z`;
  const changed =
    removeWaiver(entry, reader({ [entry.source]: content })).at(0)?.after ?? "";
  expect(changed).not.toMatch(/--minimum-release-age/u);
  expect(changed).toContain("command: bun install");
});

test.each([
  "bun install --minimum-release-age 0.5",
  "bun install --minimum-release-age=0.5",
  "bun install --minimum-release-age 01",
])("a nonzero release age %j is not a zero-age override", (command) => {
  expect(ZERO_AGE_OVERRIDE.test(` ${command}`)).toBe(false);
});

const rolloutFile = (id: string, fields: string) =>
  `{ "id": ${JSON.stringify(id)}, ${fields} "check": ["bun", "scripts/check-${id}.ts"] }\n`;

test("guard rollout healing restores full enforcement in only the entry's own file", () => {
  const entry = waiver(
    "guard-rollout",
    "scripts/guard-rollouts/fixture-guard.json",
    "fixture-guard",
  );
  const other = {
    file: "scripts/guard-rollouts/other-guard.json",
    source: rolloutFile(
      "other-guard",
      '"type": "changed-lines", "expiresAt": "2026-10-06T00:00:00.000Z",',
    ),
  };
  for (const fields of [
    '"type": "changed-lines", "expiresAt": "2026-10-05T00:00:00.000Z",',
    '"expiresAt": "2026-10-05T00:00:00.000Z", "type": "changed-lines",',
  ]) {
    const changes = removeWaiver(
      entry,
      reader({
        [entry.source]: rolloutFile("fixture-guard", fields),
        [other.file]: other.source,
      }),
    );
    expect(changes.map(({ source }) => source)).toEqual([entry.source]);
    const changed = changes.at(0)?.after ?? "";
    expect(JSON.parse(changed).id).toBe("fixture-guard");
    expect(JSON.parse(changed).type).toBe("full");
    expect(JSON.parse(changed).check).toEqual([
      "bun",
      "scripts/check-fixture-guard.ts",
    ]);
    expect(changed).not.toContain(entry.expiresAt);
    expect(() =>
      removeWaiver(entry, reader({ [entry.source]: changed })),
    ).toThrow("Guard rollout scope or expiry changed");
  }
  expect(() =>
    removeWaiver(
      { ...entry, source: other.file },
      reader({ [other.file]: other.source }),
    ),
  ).toThrow(
    "Guard rollout heals only in its own file: scripts/guard-rollouts/other-guard.json (fixture-guard)",
  );
});

test("guard rollout healing rejects a changed deadline", () => {
  const entry = waiver(
    "guard-rollout",
    "scripts/guard-rollouts/fixture-guard.json",
    "fixture-guard",
  );
  const source = rolloutFile(
    "fixture-guard",
    '"type": "changed-lines", "expiresAt": "2026-10-06T00:00:00.000Z",',
  );
  expect(() => removeWaiver(entry, reader({ [entry.source]: source }))).toThrow(
    "Guard rollout scope or expiry changed",
  );
});

const repositoryRoot = path.resolve(import.meta.dir, "..");
// The repository formatter's own layout of `contents` committed as `file`,
// spawned here rather than through the module under test.
const repositoryFormatter = (file: string, contents: string) => {
  const result = Bun.spawnSync(
    [process.execPath, "fmt", "--stdin-filepath", file],
    {
      cwd: repositoryRoot,
      stdin: Buffer.from(contents),
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  return { exitCode: result.exitCode, stdout: result.stdout.toString() };
};

test("a guard rollout removal is laid out as the repository formatter writes it", () => {
  const entry = waiver(
    "guard-rollout",
    "scripts/guard-rollouts/fixture-guard.json",
    "fixture-guard",
  );
  // Committed rollouts pass the format check, so the fixture starts as one.
  const before = repositoryFormatter(
    entry.source,
    rolloutFile(
      "fixture-guard",
      '"type": "changed-lines", "expiresAt": "2026-10-05T00:00:00.000Z",',
    ),
  ).stdout;
  const after =
    removeWaiver(entry, reader({ [entry.source]: before })).at(0)?.after ?? "";
  const formatted = repositoryFormatter(entry.source, after);
  expect(formatted.exitCode).toBe(0);
  expect(after).toBe(formatted.stdout);
  expect(JSON.parse(after)).toEqual({
    id: "fixture-guard",
    type: "full",
    check: ["bun", "scripts/check-fixture-guard.ts"],
  });
});

test("every automatic removal kind writes files the formatter leaves unchanged", () => {
  const quarantineSource =
    '// test-quarantine-expires: 2026-10-05T00:00:00.000Z\ntest.skip("case", () => {});\ntest.skip("other", () => {});';
  const quarantine = readTestQuarantines({ "a.test.ts": quarantineSource }).at(
    0,
  );
  if (!quarantine) {
    throw new TypeError("fixture quarantine missing");
  }
  const flaky = (id: string, expires: string): QuarantineEntry => ({
    id,
    owner: "octocat",
    reason: "Fails intermittently.",
    created: "2026-10-01",
    expires,
  });
  const suppression = {
    ...waiver(
      "suppression-waiver",
      "scripts/suppression-waivers.json",
      "SW-0001",
    ),
    expiresAt: "2026-10-05",
  };
  // Fixtures start unformatted where the owner allows it, so the formatter
  // has to lay out more than the edited span.
  const fixtures: {
    entry: DatedWaiver;
    files: Readonly<Record<string, string>>;
  }[] = [
    {
      entry: waiver(
        "guard-rollout",
        "scripts/guard-rollouts/fixture-guard.json",
        "fixture-guard",
      ),
      files: {
        "scripts/guard-rollouts/fixture-guard.json": rolloutFile(
          "fixture-guard",
          '"type": "changed-lines", "expiresAt": "2026-10-05T00:00:00.000Z",',
        ),
      },
    },
    {
      entry: waiver("no-llms-txt", ".claude/mcp/doc-sources.ts"),
      files: {
        ".claude/mcp/doc-sources.ts":
          'export const DOC_SOURCES = { existing: { dependencies: ["other"], url: "https://other.com/llms.txt" } } as const;\nexport const DOC_SOURCE_EXCLUSIONS = [{ dependency: "package", expiresAt: "2026-10-05T00:00:00.000Z" }, { dependency: "other", expiresAt: "2026-10-06T00:00:00.000Z" }];\n',
      },
    },
    {
      entry: waiver("release-age-exclusion", "bunfig.toml"),
      files: {
        "bunfig.toml":
          '[install]\n "package", # quarantine-expires: 2026-10-05T00:00:00.000Z\n "other", # quarantine-expires: 2026-10-06T00:00:00.000Z\n',
      },
    },
    {
      entry: waiver(
        "release-age-exception",
        "docker-compose.yml",
        "command: bun install --minimum-release-age 0",
      ),
      files: {
        "docker-compose.yml":
          "command: bun install --minimum-release-age 0\n# release-age-quarantine-exception: 2026-10-05T00:00:00.000Z\n",
      },
    },
    {
      entry: waiver(
        "dependency-audit",
        "scripts/dependency-audit-baseline.json",
      ),
      files: {
        "scripts/dependency-audit-baseline.json":
          '{"accepted":[{"id":"package","expiresOn":"2026-10-05"},{"id":"other","expiresOn":"2026-10-06"}]}\n',
      },
    },
    { entry: quarantine, files: { "a.test.ts": quarantineSource } },
    {
      entry: {
        ...waiver(
          "flaky-test-quarantine",
          "scripts/flaky-test-quarantine.json",
          "packages/example/src/b.test.ts::probed",
        ),
        expiresAt: "2026-10-05",
      },
      files: {
        "scripts/flaky-test-quarantine.json": serializeRegistry({
          entries: [
            flaky("packages/example/src/a.test.ts::kept", "2026-10-06"),
            flaky("packages/example/src/b.test.ts::probed", "2026-10-05"),
          ],
        }),
      },
    },
    {
      entry: suppression,
      files: {
        [suppression.source]: JSON.stringify({
          waivers: [
            {
              id: suppression.id,
              kind: "temporary",
              rule: "require-search-scope/require-search-scope",
              file: "example.ts",
              symbol: "example",
              count: 1,
              reason: "fixture",
              evidence: "example.test.ts",
              expires: suppression.expiresAt,
            },
          ],
        }),
        "example.ts":
          "// eslint-disable-next-line require-search-scope/require-search-scope, other/rule -- retained reason\nexport const example = () => 1;\n",
      },
    },
  ];
  // `Object.entries` names the allowed kinds as strings.
  expect(new Set<string>(fixtures.map(({ entry }) => entry.kind))).toEqual(
    new Set(
      Object.entries(AUTOMATIC_REMOVAL_ALLOWED).flatMap(([kind, allowed]) =>
        allowed ? [kind] : [],
      ),
    ),
  );
  // Only the TOML owner may be refused: the format check does not cover it.
  const refused: string[] = [];
  for (const { entry, files } of fixtures) {
    for (const change of removeWaiver(entry, reader(files))) {
      const formatted = repositoryFormatter(change.source, change.after);
      if (formatted.exitCode === 0) {
        expect(change.after).toBe(formatted.stdout);
      } else {
        refused.push(change.source);
      }
    }
  }
  expect(refused).toEqual(["bunfig.toml"]);
});

test("contents the formatter refuses fail closed whatever its diagnostics echo", () => {
  // The formatter echoes the failing source line, so no diagnostic text can
  // tell a refused file type from a syntax error.
  const broken = 'const message = "No parser could be inferred" + ;\n';
  expect(repositoryFormatter("broken.ts", broken).exitCode).not.toBe(0);
  expect(() =>
    formattedAtRepositoryPath("broken.ts", broken, repositoryRoot),
  ).toThrow("bun fmt cannot format broken.ts");
});
