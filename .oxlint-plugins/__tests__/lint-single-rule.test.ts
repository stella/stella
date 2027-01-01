import { Result } from "better-result";
import { expect, test } from "bun:test";
import path from "node:path";
import * as v from "valibot";

import { settledWithin } from "@stll/test-kit";

import {
  claimedBatches,
  holdSharedRunUntilPendingForTest,
  lintRuleAcrossFiles,
  lintsAlone,
  lintSingleRule,
  runSingleRule,
  setLintRunnerForTest,
  sharedLines,
  sharedRuns,
} from "./lint-single-rule.ts";

const CODE = "plugin(rule)";
const FILES = ["/scratch/a/source.ts", "/scratch/b/source.ts"];
const SHARED_AWAIT_POINTS = [
  "mkdtemp",
  "realpath",
  "config-write",
  "source-write",
  "shared-ready",
] as const;

const nextTurn = async () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

const completeWithin = async <T>(promise: Promise<T>, label: string) =>
  await settledWithin(promise, {
    description: label,
    timeoutMs: 1000,
  });

const fakeRunnerFor =
  (code: string, reportedText: string) => async (args: readonly string[]) => {
    const formatIndex = args.indexOf("json");
    const sourceFiles = args
      .slice(formatIndex + 1)
      .filter((argument) => argument !== "--fix");
    const diagnostics = (
      await Promise.all(
        sourceFiles.map(async (filename) => {
          const source = await Bun.file(filename).text();
          return source.split("\n").flatMap((line, index) =>
            line.includes(reportedText)
              ? [
                  {
                    code,
                    filename,
                    labels: [{ span: { line: index + 1 } }],
                  },
                ]
              : [],
          );
        }),
      )
    ).flat();
    return {
      stdout: JSON.stringify({
        diagnostics,
        number_of_files: sourceFiles.length,
        number_of_rules: 1,
      }),
      stderr: "",
      exitCode: diagnostics.length === 0 ? 0 : 1,
    };
  };

const sharedReport = (lines: readonly [string, number][]) =>
  JSON.stringify({
    diagnostics: lines.map(([filename, line]) => ({
      code: CODE,
      filename,
      labels: [{ span: { line } }],
    })),
    number_of_files: FILES.length,
    number_of_rules: 1,
  });

test("a shared run without reports is clean only when oxlint exits 0", () => {
  const stdout = sharedReport([]);
  expect(sharedLines({ stdout, stderr: "", exitCode: 2 }, FILES, CODE)).toBe(
    null,
  );
  expect(sharedLines({ stdout, stderr: "", exitCode: 1 }, FILES, CODE)).toBe(
    null,
  );
  expect(sharedLines({ stdout, stderr: "", exitCode: 0 }, FILES, CODE)).toEqual(
    [[], []],
  );
});

test("a shared run with reports is accepted only when oxlint exits 1", () => {
  const stdout = sharedReport([
    ["/scratch/b/source.ts", 3],
    ["/scratch/b/source.ts", 1],
  ]);
  expect(sharedLines({ stdout, stderr: "", exitCode: 1 }, FILES, CODE)).toEqual(
    [[], [1, 3]],
  );
  expect(sharedLines({ stdout, stderr: "", exitCode: 0 }, FILES, CODE)).toBe(
    null,
  );
  expect(sharedLines({ stdout, stderr: "", exitCode: 2 }, FILES, CODE)).toBe(
    null,
  );
});

test("parser failures cannot supply clean rule coverage", async () => {
  const result = await Result.tryPromise(
    async () =>
      await lintSingleRule("no-unsafe-inner-html", "const broken = ;", {
        sourcePath: "source.tsx",
      }),
  );
  expect(Result.isError(result)).toBe(true);
  if (Result.isError(result)) {
    expect(result.error.message).toContain(
      "oxlint reported a parser or configuration error",
    );
  }
});

test("fix, scratch and override cases never share an oxlint run", () => {
  expect(lintsAlone({})).toBe(false);
  expect(lintsAlone({ cwd: "repository", fix: false })).toBe(false);
  expect(lintsAlone({ fix: true })).toBe(true);
  expect(lintsAlone({ cwd: "scratch" })).toBe(true);
  expect(lintsAlone({ overrides: [] })).toBe(true);
});

test("concurrent fix cases each return their isolated result", async () => {
  const source = 'const view = <div className="ml-2 text-right" />;';
  const isolated = {
    lines: [],
    source: 'const view = <div className="ms-2 text-end" />;',
  };
  const results = await Promise.all(
    Array.from({ length: 3 }, async () =>
      runSingleRule("no-physical-properties", source, {
        sourcePath: "source.tsx",
        fix: true,
      }),
    ),
  );
  expect(results).toEqual([isolated, isolated, isolated]);
});

test("CI tracing preserves real lint results and keeps source bodies out of stderr", async () => {
  const marker = "TRACE_FIXTURE_BODY_6200";
  const source = `const ${marker} = <div className="ml-2 text-right" />;`;
  const helper = new URL("lint-single-rule.ts", import.meta.url).href;
  const script = `
    const { runSingleRule } = await import(${JSON.stringify(helper)});
    const result = await runSingleRule("no-physical-properties", ${JSON.stringify(source)}, {
      sourcePath: "source.tsx",
      fix: true,
    });
    process.stdout.write(JSON.stringify(result) + "\\n");
  `;
  const runChild = async (ci: string) => {
    const child = Bun.spawn([process.execPath, "--eval", script], {
      env: { ...process.env, CI: ci },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, exitCode, pid: child.pid };
  };
  const quiet = await runChild("false");
  const traced = await runChild("true");
  expect(quiet.exitCode, quiet.stderr).toBe(0);
  expect(traced.exitCode, traced.stderr).toBe(0);
  expect(traced.stdout).toBe(quiet.stdout);
  expect(JSON.parse(traced.stdout)).toEqual({
    lines: [],
    source: `const ${marker} = <div className="ms-2 text-end" />;`,
  });

  const prefix = "[lint-single-rule] ";
  expect(quiet.stderr).not.toContain(prefix);
  expect(traced.stderr).not.toContain(marker);
  const positiveInteger = v.pipe(v.number(), v.integer(), v.minValue(1));
  const traceSchema = v.looseObject({
    worker: positiveInteger,
    run: v.pipe(v.number(), v.integer(), v.minValue(0)),
    rule: v.literal("no-physical-properties(no-physical-properties)"),
    elapsedMs: v.pipe(v.number(), v.minValue(0)),
    stage: v.pipe(v.string(), v.nonEmpty()),
    pid: v.optional(positiveInteger),
  });
  const traces = traced.stderr
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .map((line) => v.parse(traceSchema, JSON.parse(line.slice(prefix.length))));
  expect(traces.length).toBeGreaterThan(0);
  expect(new Set(traces.map(({ worker }) => worker))).toEqual(
    new Set([traced.pid]),
  );
  expect(new Set(traces.map(({ run }) => run)).size).toBe(1);
  expect(traces.some(({ pid }) => pid !== undefined)).toBe(true);
});

test("a held cohort stays one batch across every pre-shared await interleaving", async () => {
  const plugin = "batching-sha256";
  const code = `${plugin}(no-raw-sha256)`;
  const hash = 'new Bun.CryptoHasher("sha256");';
  const sources = [
    'const clean = "sha256";',
    [hash, "const other = 1;", hash].join("\n"),
    ["const first = 1;", hash].join("\n"),
  ] as const;
  const restoreRunner = setLintRunnerForTest(
    code,
    fakeRunnerFor(code, 'Bun.CryptoHasher("sha256")'),
  );

  try {
    for (const point of SHARED_AWAIT_POINTS) {
      const releases = sources.map(() => Promise.withResolvers<undefined>());
      const decoysReady = Promise.withResolvers<undefined>();
      const targetTaken = Promise.withResolvers<undefined>();
      let readyDecoys = 0;
      const before = sharedRuns.filter((run) => run.code === code).length;
      holdSharedRunUntilPendingForTest(code, sources.length);
      const makeTarget = async (source: string, index: number) =>
        await lintSingleRule("no-raw-sha256", source, {
          plugin,
          settings: { batchingCohort: `target-${point}` },
          delayBeforeSharedAwaitForTest: async (current) => {
            if (current === point) {
              await releases[index]?.promise;
            }
          },
          ...(index === 0
            ? {
                onSharedBatchTakenForTest: () => {
                  targetTaken.resolve(undefined);
                },
              }
            : {}),
        });
      const target = [makeTarget(sources[0], 0)];
      const decoys = sources.map(async (source) =>
        lintSingleRule("no-raw-sha256", source, {
          plugin,
          settings: { batchingCohort: `decoy-${point}` },
          delayBeforeSharedAwaitForTest: async (current) => {
            if (current === "shared-ready") {
              readyDecoys += 1;
              if (readyDecoys === sources.length) {
                decoysReady.resolve(undefined);
              }
            }
          },
        }),
      );

      await decoysReady.promise;
      for (const [index, source] of sources.entries()) {
        if (index > 0) {
          target.push(makeTarget(source, index));
        }
      }
      releases[0]?.resolve(undefined);
      await targetTaken.promise;
      releases[1]?.resolve(undefined);
      releases[2]?.resolve(undefined);

      const [targetLines] = await Promise.all([
        Promise.all(target),
        Promise.all(decoys),
      ]);
      expect(targetLines).toEqual([[], [1, 3], [2]]);
      expect(
        sharedRuns.filter((run) => run.code === code).slice(before),
      ).toEqual([
        { code, cases: 3 },
        { code, cases: 3 },
      ]);
    }
  } finally {
    restoreRunner();
  }
});

test("seeded delay orders preserve lines in one held batch", async () => {
  const plugin = "batching-browser-storage";
  const code = `${plugin}(no-raw-browser-storage)`;
  const storage = "localStorage.getItem('key');";
  const sources = [
    'const clean = "storage";',
    [storage, "const other = 1;", storage].join("\n"),
    ["const first = 1;", storage].join("\n"),
  ];
  const restoreRunner = setLintRunnerForTest(
    code,
    fakeRunnerFor(code, "localStorage.getItem"),
  );
  let random = 0x5e_ed_12_34;
  const randomDelay = () => {
    random = (Math.imul(random, 1_664_525) + 1_013_904_223) % 0x1_00_00_00_00;
    if (random < 0) {
      random += 0x1_00_00_00_00;
    }
    return random % 4;
  };

  try {
    for (let seed = 0; seed < 8; seed += 1) {
      const delays = sources.map(() =>
        Object.fromEntries(
          SHARED_AWAIT_POINTS.map((point) => [point, randomDelay()]),
        ),
      );
      const before = sharedRuns.filter((run) => run.code === code).length;
      holdSharedRunUntilPendingForTest(code, sources.length);
      const results = await Promise.all(
        sources.map(async (source, index) =>
          lintSingleRule("no-raw-browser-storage", source, {
            plugin,
            settings: { batchingSeed: seed },
            delayBeforeSharedAwaitForTest: async (point) => {
              const turns = delays[index]?.[point] ?? 0;
              for (let turn = 0; turn < turns; turn += 1) {
                await nextTurn();
              }
            },
          }),
        ),
      );
      expect(results).toEqual([[], [1, 3], [2]]);
      expect(
        sharedRuns.filter((run) => run.code === code).slice(before),
      ).toEqual([{ code, cases: 3 }]);
    }
  } finally {
    restoreRunner();
  }
});

test("setup failures settle only their request and never retain the lint slot", async () => {
  const plugin = "batching-setup-failure";
  const code = `${plugin}(isolated-setup-failure)`;
  const reportedText = "reportSetupFailure";
  const sources = [
    `const clean = true;`,
    `${reportedText}();`,
    `const first = true;\n${reportedText}();`,
  ] as const;
  const restoreRunner = setLintRunnerForTest(
    code,
    fakeRunnerFor(code, reportedText),
  );

  try {
    for (const point of SHARED_AWAIT_POINTS) {
      holdSharedRunUntilPendingForTest(code, sources.length);
      const batch = sources.map(async (source, index) =>
        Result.tryPromise(async () =>
          lintSingleRule("isolated-setup-failure", source, {
            plugin,
            settings: { failedAt: point },
            delayBeforeSharedAwaitForTest: async (current) => {
              if (index === 1 && current === point) {
                throw new Error(`injected ${point} setup failure`);
              }
            },
          }),
        ),
      );
      const results = await completeWithin(
        Promise.all(batch),
        `${point} setup-failure batch`,
      );
      expect(results[0]?.isOk() && results[0].value).toEqual([]);
      expect(results[1]?.isErr() && results[1].error.message).toContain(
        `injected ${point} setup failure`,
      );
      expect(results[2]?.isOk() && results[2].value).toEqual([2]);

      holdSharedRunUntilPendingForTest(code, 2);
      const following = await completeWithin(
        Promise.all(
          [sources[0], sources[2]].map(async (source) =>
            lintSingleRule("isolated-setup-failure", source, {
              plugin,
              settings: { followsFailureAt: point },
            }),
          ),
        ),
        `${point} following shared run`,
      );
      expect(following).toEqual([[], [2]]);
    }
  } finally {
    restoreRunner();
  }
});

test("a rejected shared run falls back to lone runs and is not counted as shared", async () => {
  const code = "no-raw-date-parsing(no-raw-date-parsing)";
  const sharedBefore = sharedRuns.filter((run) => run.code === code).length;
  const claimedBefore = claimedBatches.filter(
    (batch) => batch.code === code,
  ).length;
  holdSharedRunUntilPendingForTest(code, 3);
  const dateOnly = 'const parsed = new Date("2024-01-01");';
  // The unparsable case adds a diagnostic that is not this rule's, so the
  // shared report is rejected and every case reruns alone.
  const results = await Promise.all(
    [
      dateOnly,
      "const broken = ;",
      ["const first = 1;", dateOnly].join("\n"),
    ].map(
      async (source) =>
        await Result.tryPromise(async () =>
          lintSingleRule("no-raw-date-parsing", source),
        ),
    ),
  );
  expect(results[0]?.isOk() && results[0].value).toEqual([1]);
  expect(results[2]?.isOk() && results[2].value).toEqual([2]);
  expect(
    claimedBatches.filter((batch) => batch.code === code).slice(claimedBefore),
  ).toEqual([{ code, cases: 3 }]);
  expect(
    sharedRuns.filter((run) => run.code === code).slice(sharedBefore),
  ).toEqual([]);
});

test("the autofix harness rejects a second rewrite even after a clean report", async () => {
  const sources: string[] = [];
  const restore = setLintRunnerForTest(CODE, async (args) => {
    const file = args.at(-1);
    if (!file) {
      throw new TypeError("Expected a source path");
    }
    const source = await Bun.file(file).text();
    sources.push(source);
    await Bun.write(file, `${source};`);
    return fakeRunnerFor(CODE, "violation")(args);
  });
  try {
    const result = await Result.tryPromise(async () =>
      runSingleRule("rule", "let value", { plugin: "plugin", fix: true }),
    );
    expect(sources).toEqual(["let value", "let value;"]);
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.message).toContain("fixed point");
    }
  } finally {
    restore();
  }
});

test("an active file after a skipped file starts with fresh visitor state", async () => {
  const title = 'test("one", () => {});';
  const single = `import { test } from "bun:test";\n${title}`;
  expect(
    await lintRuleAcrossFiles(
      "no-identical-title",
      {
        "a.test.ts": `${single}\n${title}`,
        "b.test.ts": "export const skipped = true;",
        "c.test.ts": single,
      },
      { plugin: "bun-test-hygiene" },
    ),
  ).toEqual({
    "a.test.ts": [3],
    "b.test.ts": [],
    "c.test.ts": [],
  });
});

test("shared fixers produce the same output as independent runs", async () => {
  expect(
    await lintRuleAcrossFiles(
      "no-physical-properties",
      {
        "a.tsx": 'const view = <div className="ml-2 text-right" />;',
        "b.tsx": 'const view = <div className="ms-2 text-end" />;',
      },
      { fix: true },
    ),
  ).toEqual({ "a.tsx": [], "b.tsx": [] });
});

test.each(["message", "span", "fix"] as const)(
  "isolation rejects %s drift even when line numbers agree",
  async (drift) => {
    const rule = `drift-${drift}`;
    const code = `${rule}(${rule})`;
    const runs: string[][] = [];
    const restore = setLintRunnerForTest(code, async (args, cwd) => {
      const targets = args.filter((arg) => arg.endsWith(".ts"));
      const sources = await Promise.all(
        targets.map(async (file) => Bun.file(path.join(cwd, file)).text()),
      );
      runs.push(sources);
      const isolated = targets.length === 1;
      const dirty = targets.filter((_, index) => sources[index] === "dirty");
      const fix = args.includes("--fix");
      if (fix) {
        await Promise.all(
          dirty.map(async (filename) =>
            Bun.write(path.join(cwd, filename), isolated ? "correct" : "wrong"),
          ),
        );
      }
      const diagnostics = fix
        ? []
        : dirty.map((filename) => ({
            code,
            filename,
            message: drift === "message" && isolated ? "other" : "problem",
            labels: [
              {
                span: { line: 1, column: drift === "span" && isolated ? 2 : 1 },
              },
            ],
          }));
      return {
        stdout: JSON.stringify({
          diagnostics,
          number_of_files: targets.length,
          number_of_rules: 1,
        }),
        stderr: "",
        exitCode: diagnostics.length === 0 ? 0 : 1,
      };
    });
    try {
      const result = await Result.tryPromise(async () =>
        lintRuleAcrossFiles(
          rule,
          {
            "a.ts": "dirty",
            "b.ts": "skipped",
            "c.ts": "clean",
          },
          { fix: drift === "fix" },
        ),
      );
      expect(runs).toEqual([
        ["dirty", "skipped", "clean"],
        ["clean", "skipped", "dirty"],
        ["dirty"],
      ]);
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error.message).toContain("Shared visitors changed");
      }
    } finally {
      restore();
    }
  },
);

const checkSiblingIsolation = async () => {
  const rule = "sibling-import";
  const code = `${rule}(${rule})`;
  const files = {
    "a.ts": 'import "./b";',
    "b.ts": "export const sibling = true;",
  };
  const calls: string[][] = [];
  const restore = setLintRunnerForTest(code, async (args, cwd) => {
    const targets = args.filter((arg) => arg.endsWith(".ts"));
    calls.push(targets);
    for (const [file, source] of Object.entries(files)) {
      expect(await Bun.file(path.join(cwd, file)).text()).toBe(source);
    }
    return {
      stdout: JSON.stringify({
        diagnostics: [],
        number_of_files: targets.length,
        number_of_rules: 1,
      }),
      stderr: "",
      exitCode: 0,
    };
  });
  try {
    const expected = { "a.ts": [], "b.ts": [] };
    expect(await lintRuleAcrossFiles(rule, files)).toEqual(expected);
    // The second call exercises the cached isolation decision.
    expect(await lintRuleAcrossFiles(rule, files)).toEqual(expected);
    expect(calls).toEqual([
      ["a.ts", "b.ts"],
      ["a.ts"],
      ["b.ts"],
      ["a.ts", "b.ts"],
    ]);
  } finally {
    restore();
  }
};

test("sibling imports stay at their real paths and isolation probes run once per runner", async () => {
  await checkSiblingIsolation();
  await checkSiblingIsolation();
});
