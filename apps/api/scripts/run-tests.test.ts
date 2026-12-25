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

import {
  waitForExternalState,
  waitForFileContent,
} from "@stll/property-testing/external-state";

import { encodePlanFileList } from "../../../scripts/plan-output-codec";
import { API_TEST_FILES_ENCODED_ENV } from "./test-file-shards";
import { API_TEST_PRELOADS } from "./test-preloads";

const apiRoot = path.resolve(import.meta.dirname, "..");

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
      const runnerSource = readFileSync(
        path.join(import.meta.dirname, "run-tests.ts"),
        "utf-8",
      );
      const fixtureScripts = path.join(directory, "scripts");
      const marker = path.join(directory, "ready");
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
        symlinkSync(
          Bun.resolveSync(imported.path, import.meta.dirname),
          target,
        );
      }
      writeFileSync(path.join(fixtureScripts, "run-tests.ts"), runnerSource);
      const environment = path.join(directory, API_TEST_PRELOADS.environment);
      mkdirSync(path.dirname(environment), { recursive: true });
      writeFileSync(environment, "export {};\n");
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
        [process.execPath, path.join(fixtureScripts, "run-tests.ts")],
        {
          cwd: directory,
          detached: true,
          stdout: "ignore",
          stderr: "pipe",
          env: {
            ...process.env,
            CI: "true",
            API_TEST_ARTIFACT_DIR: path.join(directory, "diagnostics"),
            [API_TEST_FILES_ENCODED_ENV]: encodePlanFileList([testFile]),
            API_TEST_SHARD: "",
            API_TEST_DURATIONS_FILE: "",
            API_TEST_DURATIONS_HASH: "",
            STELLA_PGLITE_SNAPSHOT_CACHE_DIR: "",
          },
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
