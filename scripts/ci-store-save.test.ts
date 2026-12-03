import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  CACHE_SAVE_WORKER_FILE,
  createSaveMonitor,
  createSaveProgress,
  runCacheSave,
} from "./ci-store-save";

const node = Bun.which("node");
if (node === null) {
  throw new TypeError("Cache supervisor tests require the Node action runtime");
}
const launcher = path.resolve(
  import.meta.dir,
  "../.github/actions/ci-store-save/index.mjs",
);

test("the action has one main phase and no post-job save", () => {
  const action = v.parse(
    v.object({ runs: v.record(v.string(), v.unknown()) }),
    Bun.YAML.parse(
      readFileSync(
        path.resolve(
          import.meta.dir,
          "../.github/actions/ci-store-save/action.yml",
        ),
        "utf-8",
      ),
    ),
  );
  expect(action.runs["main"]).toBe("index.mjs");
  expect(action.runs).not.toHaveProperty("post");
  expect(action.runs).not.toHaveProperty("post-if");
});

test("the native Node entry saves immediately and converts preparation failures into warning telemetry", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cache-save-action-"));
  try {
    const summary = path.join(directory, "summary");
    const failed = Bun.spawnSync([node, launcher], {
      env: {
        PATH: directory,
        INPUT_KEY: "fixture",
        INPUT_PATH: directory,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    const log = new TextDecoder().decode(failed.stdout);
    expect(failed.exitCode).toBe(0);
    expect(log).toContain("::warning title=install-store-save::");
    expect(log).toContain("refusing a gzip cache save");
    expect(log).toContain('"outcome":"failed"');
    expect(readFileSync(summary, "utf-8")).toContain('"saveMs":');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("missing main-phase inputs warn without failing the action", () => {
  const result = Bun.spawnSync([node, launcher], { env: {} });
  const log = new TextDecoder().decode(result.stdout);
  expect(result.exitCode).toBe(0);
  expect(log).toContain("Missing cache action inputs");
  expect(log).toContain('"outcome":"failed"');
});

const runFixture = async (source: string) => {
  const directory = mkdtempSync(path.join(tmpdir(), "cache-save-test-"));
  const inheritedTemp = mkdtempSync(path.join(tmpdir(), "cache-save-parent-"));
  const entry = path.join(directory, "worker.cjs");
  writeFileSync(entry, source);
  try {
    return await runCacheSave({
      entry,
      directory,
      env: {
        ...process.env,
        TMPDIR: inheritedTemp,
        TEMP: inheritedTemp,
        TMP: inheritedTemp,
      },
      progress: createSaveProgress(0),
      now: () => 0,
      executable: node,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(inheritedTemp, { recursive: true, force: true });
  }
};

test("the downloaded cache worker runs as an ES module without a package.json", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cache-save-esm-"));
  const entry = path.join(directory, CACHE_SAVE_WORKER_FILE);
  writeFileSync(
    entry,
    `
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    require('node:fs').writeFileSync('esm-executed', 'yes');
    console.log('Cache saved with key: fixture');
  `,
  );
  try {
    expect(
      await runCacheSave({
        entry,
        directory,
        env: process.env,
        progress: createSaveProgress(0),
        now: () => 0,
        executable: node,
      }),
    ).toBe("saved");
    expect(readFileSync(path.join(directory, "esm-executed"), "utf-8")).toBe(
      "yes",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("only increasing byte counters reset stall time, independently of total duration", () => {
  const progress = createSaveProgress(0);
  for (let time = 500; time <= 600_000; time += 500) {
    progress.advance({ phase: "archive", bytes: time, time });
    expect(progress.stalled(time + 999, 1000)).toBe(false);
  }
  progress.advance({ phase: "archive", bytes: 600_000, time: 600_500 });
  progress.advance({ phase: "archive", bytes: 0, time: 600_750 });
  expect(progress.stalled(601_000, 1000)).toBe(true);
  progress.advance({ phase: "upload", bytes: 1, time: 601_100 });
  expect(progress.stalled(602_099, 1000)).toBe(false);
  expect(progress.stalled(602_100, 1000)).toBe(true);
});

const STALL_MS = 1000;

test.each(["cache.tzst", "cache.tar"])(
  "%s growth resets the stall window and unchanged bytes let it expire",
  (filename) => {
    const directory = mkdtempSync(path.join(tmpdir(), "cache-save-archive-"));
    try {
      const archive = path.join(directory, "archive", filename);
      mkdirSync(path.dirname(archive));
      let now = 0;
      const monitor = createSaveMonitor({
        directory,
        progress: createSaveProgress(now),
        now: () => now,
      });
      for (const payload of ["one", "one-two", "one-two-three"]) {
        now += STALL_MS - 1;
        writeFileSync(archive, payload);
        expect(monitor.stalled(STALL_MS)).toBe(false);
      }
      now += STALL_MS;
      expect(monitor.stalled(STALL_MS)).toBe(true);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  },
);

test("upload byte progress carries across chunks and repeated counters do not extend the deadline", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "cache-save-upload-"));
  try {
    let now = 0;
    const monitor = createSaveMonitor({
      directory,
      progress: createSaveProgress(now),
      now: () => now,
    });
    for (const bytes of [1, 2, 3]) {
      now += STALL_MS - 1;
      monitor.output("Sent ");
      monitor.output(`${bytes} of 8\n`);
      expect(monitor.stalled(STALL_MS)).toBe(false);
    }
    now += STALL_MS;
    monitor.output("Sent 3 of 8\n");
    expect(monitor.stalled(STALL_MS)).toBe(true);
    monitor.output("Cache saved with key: fixture\n");
    expect(monitor.outcome()).toBe("saved");
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("the Node worker uses the watched archive root even when it inherits another temp directory", async () => {
  const result = await runFixture(`
    const {realpathSync} = require('node:fs');
    const {tmpdir} = require('node:os');
    if (realpathSync(tmpdir()) !== realpathSync(process.cwd())) {
      process.exitCode = 1;
    } else {
      console.log('Cache saved with key: fixture');
    }
  `);
  expect(result).toBe("saved");
});

test("cache-tool failures and warning-only exits remain distinct from a committed save", async () => {
  expect(await runFixture("process.exit(1)")).toBe("failed");
  expect(
    await runFixture("console.log('::warning::Cache service unavailable')"),
  ).toBe("warning");
});

const killCompressor = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      error.code === "ESRCH"
    )) {
      throw error;
    }
  }
};

test("a stalled Unix save kills its compressor descendants too", async () => {
  if (process.platform === "win32") {
    return;
  }
  const directory = mkdtempSync(path.join(tmpdir(), "cache-save-tree-"));
  const entry = path.join(directory, "worker.cjs");
  const compressor = `
    const server = require('node:net').createServer();
    server.listen(0, '127.0.0.1', () => console.log('compressor-ready ' + process.pid));
  `;
  // The compressor keeps the supervisor's output pipe open if the supervisor
  // kills only its immediate child. It has no dependency on that child's stdin.
  writeFileSync(
    entry,
    `
    const {spawn} = require('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(compressor)}], {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
  `,
  );
  const ready = Promise.withResolvers<number>();
  const deadline = AbortSignal.timeout(4500);
  const deadlineReached = Promise.withResolvers<never>();
  const expire = () => deadlineReached.reject(deadline.reason);
  deadline.addEventListener("abort", expire, { once: true });
  let now = 0;
  let poll: () => void = () => undefined;
  let compressorPid: number | undefined;
  let output = "";
  const worker = { closed: false };
  const run = runCacheSave({
    entry,
    directory,
    env: process.env,
    progress: createSaveProgress(now),
    executable: node,
    stallMs: STALL_MS,
    now: () => now,
    scheduleInterval: (callback) => {
      poll = callback;
      return () => {
        poll = () => undefined;
      };
    },
    reportOutput: (chunk) => {
      output += chunk.toString();
      const pid = /compressor-ready (\d+)\n/u.exec(output)?.[1];
      if (pid !== undefined && compressorPid === undefined) {
        compressorPid = Number(pid);
        ready.resolve(compressorPid);
      }
    },
  }).then((result) => {
    worker.closed = true;
    return result;
  });
  try {
    expect(
      await Promise.race([ready.promise, run, deadlineReached.promise]),
    ).toBeNumber();
    now = STALL_MS;
    poll();
    expect(await Promise.race([run, deadlineReached.promise])).toBe("stalled");
  } finally {
    deadline.removeEventListener("abort", expire);
    if (!worker.closed) {
      now = STALL_MS;
      poll();
      if (compressorPid !== undefined) {
        killCompressor(compressorPid);
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
