import { Result } from "better-result";
import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  waitForExternalState,
  waitForFileContent,
} from "@stll/property-testing/external-state";
import { parseJunitTestCases } from "@stll/scripts/src/junit-test-cases";
import {
  OVER_MEMORY_EXIT_CODE,
  readApiBatchPeak,
} from "@stll/scripts/src/test-batch-output-markers";

import { encodePlanFileList } from "../../../scripts/plan-output-codec";
import { batchOutcomesArgument, batchOutcomesSchema } from "./batch-outcomes";
import { API_TEST_FILES_ENCODED_ENV } from "./test-file-shards";
import { API_TEST_LANES_ENV } from "./test-lanes";
import { API_TEST_PRELOADS } from "./test-preloads";

const apiRoot = path.resolve(import.meta.dirname, "..");

/** A copy of the runner over an empty API package in `directory`. */
const installRunner = (directory: string) => {
  const runnerSource = readFileSync(
    path.join(import.meta.dirname, "run-tests.ts"),
    "utf-8",
  );
  const fixtureScripts = path.join(directory, "scripts");
  mkdirSync(fixtureScripts);
  mkdirSync(path.join(directory, "src"));
  symlinkSync(
    path.resolve(apiRoot, "../../node_modules"),
    path.join(directory, "node_modules"),
    "dir",
  );
  for (const imported of new Bun.Transpiler({ loader: "ts" }).scanImports(
    runnerSource,
  )) {
    if (!imported.path.startsWith(".")) {
      continue;
    }
    const target = path.resolve(fixtureScripts, `${imported.path}.ts`);
    mkdirSync(path.dirname(target), { recursive: true });
    symlinkSync(Bun.resolveSync(imported.path, import.meta.dirname), target);
  }
  writeFileSync(path.join(fixtureScripts, "run-tests.ts"), runnerSource);
  const environment = path.join(directory, API_TEST_PRELOADS.environment);
  mkdirSync(path.dirname(environment), { recursive: true });
  writeFileSync(environment, "export {};\n");
};

const runnerEnvironment = (directory: string, ...testFiles: string[]) => ({
  ...process.env,
  CI: "true",
  API_TEST_ARTIFACT_DIR: path.join(directory, "diagnostics"),
  [API_TEST_FILES_ENCODED_ENV]: encodePlanFileList(testFiles),
  API_TEST_SHARD: "",
  API_TEST_DURATIONS_FILE: "",
  API_TEST_DURATIONS_HASH: "",
  STELLA_PGLITE_SNAPSHOT_CACHE_DIR: "",
});

/** The two kinds of child a run can be stopped in, and the file each blocks in. */
const BLOCKED_CHILD = {
  "snapshot builder": {
    testFile: "src/blocked.db.test.ts",
    blocksIn: "scripts/build-pglite-snapshot.ts",
  },
  "test batch": {
    testFile: "src/blocked.test.ts",
    blocksIn: "src/blocked.test.ts",
  },
} as const;

for (const { signal, child } of [
  { signal: "SIGINT", child: "snapshot builder" },
  { signal: "SIGTERM", child: "snapshot builder" },
  { signal: "SIGTERM", child: "test batch" },
] as const) {
  const { testFile, blocksIn } = BLOCKED_CHILD[child];
  test.skipIf(process.platform === "win32")(
    `runner ${signal} ends a blocked ${child} and its descendant`,
    async () => {
      const directory = mkdtempSync(
        path.join(tmpdir(), "api-snapshot-process-"),
      );
      installRunner(directory);
      const marker = path.join(directory, "ready");
      writeFileSync(path.join(directory, testFile), "export {};\n");
      writeFileSync(
        path.join(directory, blocksIn),
        `
        import { renameSync } from "node:fs";
        const descendant = Bun.spawn(["sh", "-c", 'trap "" INT TERM; sleep 300 & echo "$!"; wait'], {
          stdout: "pipe", stderr: "ignore",
        });
        const ready = await descendant.stdout.getReader().read();
        const leafPid = new TextDecoder().decode(ready.value).trim();
        // The test reads the marker as soon as it exists: publish it whole.
        await Bun.write(${JSON.stringify(`${marker}.partial`)}, String(process.pid) + " " + String(descendant.pid) + " " + leafPid + "\\n");
        renameSync(${JSON.stringify(`${marker}.partial`)}, ${JSON.stringify(marker)});
        setInterval(() => {}, 1000);
        await new Promise(() => {});
      `,
      );
      const runner = Bun.spawn(
        [process.execPath, path.join(directory, "scripts/run-tests.ts")],
        {
          cwd: directory,
          detached: true,
          stdout: "ignore",
          stderr: "pipe",
          env: runnerEnvironment(directory, testFile),
        },
      );
      const pids: number[] = [];
      try {
        const announced = await waitForFileContent({
          description: `${child} announces itself, its descendant and the leaf`,
          path: marker,
          // The child publishes the marker whole (written aside, then
          // renamed) and ends it with a newline. Content without the newline
          // is not complete yet, whoever wrote it; complete content goes to
          // the assertions below, so a malformed announcement fails at once.
          parse: (content) =>
            content.endsWith("\n")
              ? content.trim().split(" ").map(Number)
              : undefined,
        });
        expect(announced).toHaveLength(3);
        expect(
          announced.every((pid) => Number.isSafeInteger(pid) && pid > 1),
        ).toBe(true);
        pids.push(...announced);
        expect(
          pids.every((pid) => Result.try(() => process.kill(pid, 0)).isOk()),
        ).toBe(true);
        runner.kill(signal);
        await runner.exited;
        for (const pid of pids) {
          await waitForExternalState({
            description: `${child} process ${pid} exits after ${signal}`,
            read: () => {
              const status =
                process.platform === "linux"
                  ? Result.try(() =>
                      readFileSync(`/proc/${pid}/status`, "utf-8"),
                    )
                  : undefined;
              return (
                Result.try(() => process.kill(pid, 0)).isErr() ||
                (status?.isOk() && /^State:\s+Z\b/mu.test(status.value))
              );
            },
          });
        }
        expect(runner.exitCode).toBeGreaterThan(0);
      } finally {
        Result.try(() => process.kill(-runner.pid, "SIGKILL"));
        for (const pid of pids) {
          Result.try(() => process.kill(pid, "SIGKILL"));
        }
        await runner.exited;
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
}

test.each([
  { ends: "every test passes", body: "", status: OVER_MEMORY_EXIT_CODE },
  { ends: "a test fails", body: 'throw new Error("no");', status: 1 },
  {
    ends: "the process exits with the memory status itself",
    body: `process.exit(${OVER_MEMORY_EXIT_CODE});`,
    status: 1,
  },
])(
  "a run over the memory budget fails, and names memory alone only when $ends",
  async ({ body, status }) => {
    const directory = mkdtempSync(path.join(tmpdir(), "api-runner-memory-"));
    try {
      installRunner(directory);
      const testFile = "src/large.test.ts";
      writeFileSync(
        path.join(directory, testFile),
        `import { test } from "bun:test"; test("large", () => { ${body} });\n`,
      );
      // The real verdict against a budget that any process exceeds.
      const budgets = path.join(directory, "scripts/resource-usage.ts");
      const real = JSON.stringify(
        path.join(import.meta.dirname, "resource-usage.ts"),
      );
      rmSync(budgets);
      writeFileSync(
        budgets,
        `import { batchMemoryVerdict as verdict } from ${real};
export * from ${real};
export const batchMemoryVerdict = (options) => verdict({ ...options, budgetMb: 1 });
`,
      );
      const reportPath = path.join(directory, "junit.xml");
      const runner = Bun.spawn(
        [
          process.execPath,
          path.join(directory, "scripts/run-tests.ts"),
          "--reporter=junit",
          `--reporter-outfile=${reportPath}`,
        ],
        {
          cwd: directory,
          stdout: "pipe",
          stderr: "pipe",
          env: runnerEnvironment(directory, testFile),
        },
      );
      const [exitCode, stdout] = await Promise.all([
        runner.exited,
        new Response(runner.stdout).text(),
        new Response(runner.stderr).text(),
      ]);
      expect(exitCode).toBe(status);
      expect(readApiBatchPeak(stdout)?.peakMb).toBeGreaterThan(1);
      if (status === OVER_MEMORY_EXIT_CODE) {
        expect(
          parseJunitTestCases(readFileSync(reportPath, "utf-8")),
        ).toMatchObject([{ name: "large", failure: undefined }]);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

// A heavy file is a batch of its own, so both kinds of end meet in one run.
const HEAVY_FILE = "// @modelcontextprotocol/client\n";
const FAILED = `${HEAVY_FILE}import { test } from "bun:test"; test("fails", () => { throw new Error("no"); });\n`;

test.each([
  {
    end: "its memory budget",
    source: `${HEAVY_FILE}import { test } from "bun:test"; test("large", () => {});\n`,
    incomplete: "over its memory budget",
    exitCode: { failedFirst: 1, endedFirst: 1 },
  },
  {
    end: "its own exit",
    source: `${HEAVY_FILE}process.exit(3);\n`,
    incomplete: "exit 3 without a failed test",
    exitCode: { failedFirst: 1, endedFirst: 3 },
  },
])(
  "the runner names a batch ended by $end beside one with a failed test, in either order",
  async ({ source, incomplete, exitCode }) => {
    for (const { failed, ended, status } of [
      {
        failed: "src/a.test.ts",
        ended: "src/b.test.ts",
        status: exitCode.failedFirst,
      },
      {
        failed: "src/b.test.ts",
        ended: "src/a.test.ts",
        status: exitCode.endedFirst,
      },
    ]) {
      const directory = mkdtempSync(path.join(tmpdir(), "api-runner-ends-"));
      try {
        installRunner(directory);
        writeFileSync(path.join(directory, failed), FAILED);
        writeFileSync(path.join(directory, ended), source);
        const budgets = path.join(directory, "scripts/resource-usage.ts");
        const real = JSON.stringify(
          path.join(import.meta.dirname, "resource-usage.ts"),
        );
        rmSync(budgets);
        writeFileSync(
          budgets,
          `import { batchMemoryVerdict as verdict } from ${real};
export * from ${real};
export const batchMemoryVerdict = (options) =>
  verdict(options.testFiles.includes(${JSON.stringify(ended)}) ? { ...options, budgetMb: 1 } : options);
`,
        );
        const outcomesPath = path.join(directory, "batches.json");
        const runner = Bun.spawn(
          [
            process.execPath,
            path.join(directory, "scripts/run-tests.ts"),
            batchOutcomesArgument(outcomesPath),
          ],
          {
            cwd: directory,
            stdout: "ignore",
            stderr: "ignore",
            env: {
              ...runnerEnvironment(directory, failed, ended),
              [API_TEST_LANES_ENV]: "2",
            },
          },
        );
        expect(await runner.exited).toBe(status);
        const outcomes = v.parse(
          batchOutcomesSchema,
          JSON.parse(readFileSync(outcomesPath, "utf-8")),
        );
        expect(outcomes).toHaveLength(2);
        expect(outcomes).toContainEqual({ files: [failed], incomplete: null });
        expect(outcomes).toContainEqual({
          files: [ended],
          incomplete: expect.stringContaining(incomplete),
        });
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  },
);

test("only the batch that hit its limit is listed as failed", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "api-runner-stop-"));
  try {
    installRunner(directory);
    const files = ["src/first.test.ts", "src/second.test.ts"];
    for (const [index, file] of files.entries()) {
      // One heavy and one regular batch can run side by side.
      const prefix = index === 0 ? HEAVY_FILE : "";
      writeFileSync(
        path.join(directory, file),
        `${prefix}setInterval(() => {}, 1000); await new Promise(() => {});`,
      );
    }
    const runner = Bun.spawn([process.execPath, "scripts/run-tests.ts"], {
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...runnerEnvironment(directory, ...files),
        [API_TEST_LANES_ENV]: "2",
        API_TEST_CHILD_TIMEOUT_MS: "500",
      },
    });
    const [exit, stdout, stderr] = await Promise.all([
      runner.exited,
      new Response(runner.stdout).text(),
      new Response(runner.stderr).text(),
    ]);
    expect(exit).toBe(124);
    const cause = /batch ([\w-]+ batch \d+\/\d+) exceeded 500ms/u.exec(
      stderr,
    )?.[1];
    expect(cause).toBeDefined();
    expect(stdout).toContain("1 failed, 1 stopped");
    expect(stdout).toContain(`API batch timeout: ${String(cause)}; files: `);
    expect(stdout).toContain(`stopped because ${String(cause)} hit its limit`);
    expect(stdout.match(/\(exit 124\)/gu)).toHaveLength(1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
