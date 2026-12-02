import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  createInstallWatchdog,
  INSTALL_STALL_MS,
  installStoreProgress,
  installWarningBudgetMs,
  parseInstallRestoreOutcome,
  retryStalledInstall,
  runLoggedInstall,
} from "./ci-install";

const roots: string[] = [];
test("Windows installs retain cold-install headroom regardless of cache contents", () => {
  expect(installWarningBudgetMs("win32")).toBe(240_000);
  expect(installWarningBudgetMs("linux")).toBe(120_000);
  expect(installWarningBudgetMs("darwin")).toBe(120_000);
});
test("caller warning budgets retain platform validation", () => {
  expect(installWarningBudgetMs("linux", "90000")).toBe(90_000);
  expect(installWarningBudgetMs("win32", "90000")).toBe(90_000);
  expect(installWarningBudgetMs("linux", "")).toBe(120_000);
  for (const value of ["0", "-1", "1.5", "NaN", "Infinity", "120001", "1e3"]) {
    expect(() => installWarningBudgetMs("linux", value)).toThrow(
      "within the platform limit",
    );
  }
  expect(() => installWarningBudgetMs("win32", "240001")).toThrow(
    "within the platform limit",
  );
});
test("restore telemetry distinguishes cold, seeded, and uncached installs", () => {
  for (const outcome of ["hit", "cold", "partial", "uncached"] as const) {
    expect(parseInstallRestoreOutcome(outcome)).toBe(outcome);
  }
  expect(parseInstallRestoreOutcome(undefined)).toBe("cold");
  expect(() => parseInstallRestoreOutcome("missing")).toThrow(
    "Invalid installer cache restore outcome",
  );
});
test("the workflow leaves install budgets to the platform owner", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/ci.yml", import.meta.url),
    "utf-8",
  );
  expect(workflow).not.toContain("CI_INSTALL_CACHE_RESTORED");
  expect(workflow).not.toContain("Select install budget from restored cache");
});
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

test("failed installers do not retry and stalled installers retry exactly once", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ci-install-"));
  roots.push(root);
  const logFile = path.join(root, "logs/install.log");
  expect(
    await runLoggedInstall({
      command: [
        process.execPath,
        "-e",
        'console.log("stdout evidence"); console.error("stderr evidence"); process.exit(7)',
      ],
      logFile,
    }),
  ).toBe(7);
  const failed = readFileSync(logFile, "utf-8");
  expect(failed).toContain("stdout evidence");
  expect(failed).toContain("stderr evidence");
  expect(failed.match(/Install started/gu)).toHaveLength(1);
  expect(
    await runLoggedInstall({
      command: [
        process.execPath,
        "-e",
        'console.log("partial output before hang"); setInterval(() => {}, 1000)',
      ],
      logFile,
      budgetMs: installWarningBudgetMs("linux", "500"),
      stallMs: 500,
      progressRoots: [],
    }),
  ).not.toBe(0);
  const hung = readFileSync(logFile, "utf-8");
  expect(hung).toContain("partial output before hang");
  expect(hung).toContain("Install finished;");
  expect(hung).toContain("kind=infra class=install-stall");
  expect(hung.match(/Install started/gu)).toHaveLength(2);
  expect(hung).toContain("class=install-stall");
});

test("a stalled attempt waits for backoff before retrying once", async () => {
  const events: string[] = [];
  const result = await retryStalledInstall(
    async (attempt) => {
      events.push(`attempt ${attempt}`);
      return attempt === 1
        ? { exitCode: 137, stalled: true }
        : { exitCode: 0, stalled: false };
    },
    async () => {
      await Promise.resolve();
      events.push("backoff complete");
    },
  );
  expect(events).toEqual(["attempt 1", "backoff complete", "attempt 2"]);
  expect(result).toEqual({ exitCode: 0, stalled: false, retried: true });
});

// timeout: exercise Bun's real HTTP idle timer and allow the native retry.
test("a frozen install recovers from an idle tarball response within one attempt", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ci-install-registry-"));
  roots.push(root);
  const pkgName = "colophon-catalog";
  const version = "1.0.0";
  const manifest = { name: pkgName, version };
  const archive = new Bun.Archive(
    { "package/package.json": JSON.stringify(manifest) },
    { compress: "gzip" },
  );
  const tarball = await archive.blob();
  const firstByte = new Uint8Array(await tarball.slice(0, 1).arrayBuffer());
  const integrity = `sha512-${new Bun.CryptoHasher("sha512")
    .update(await tarball.arrayBuffer())
    .digest("base64")}`;
  const tarballPath = `/${pkgName}/-/${pkgName}-${version}.tgz`;
  let phase: "prepare" | "install" = "prepare";
  let transfers = 0;
  const registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === `/${pkgName}`) {
        return Response.json({
          name: pkgName,
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              ...manifest,
              dist: { tarball: new URL(tarballPath, url).href, integrity },
            },
          },
        });
      }
      if (url.pathname !== tarballPath) {
        return new Response(null, { status: 404 });
      }
      if (phase === "prepare") {
        return new Response(tarball);
      }
      transfers += 1;
      if (transfers > 1) {
        return new Response(tarball);
      }
      // Send headers and a partial body, then leave the socket open.
      const body = new ReadableStream({
        start: (controller) => controller.enqueue(firstByte),
      });
      return new Response(body, {
        headers: { "Content-Length": String(tarball.size) },
      });
    },
  });
  const run = async (
    args: string[],
    cacheDirectory: string,
    timeout: number,
  ) => {
    const child = Bun.spawn([process.execPath, ...args], {
      cwd: root,
      env: {
        BUN_CONFIG_REGISTRY: registry.url.href,
        BUN_INSTALL_CACHE_DIR: path.join(root, cacheDirectory),
        BUN_INSTALL_GLOBAL_STORE: "0",
        STELLA_CI_INSTALL_FLAGS: JSON.stringify([
          "--frozen-lockfile",
          "--ignore-scripts",
        ]),
        CI: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
      killSignal: "SIGKILL",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
  };
  const logFile = path.join(root, "install.log");
  try {
    await Bun.write(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "printing-register",
        dependencies: { [pkgName]: version },
      }),
    );
    // Generate the lock with the same Bun, then install from an empty cache.
    await run(
      ["install", "--lockfile-only", "--ignore-scripts"],
      "lockfile-cache",
      8000,
    );
    phase = "install";
    await run(
      [path.join(import.meta.dir, "ci-install.ts"), logFile],
      "cache",
      25_000,
    );
    expect(transfers).toBe(2);
    expect(
      (await Bun.file(logFile).text()).match(/Install started/gu),
    ).toHaveLength(1);
    expect(
      await Bun.file(
        path.join(root, "node_modules", pkgName, "package.json"),
      ).json(),
    ).toEqual(manifest);
  } finally {
    await registry.stop(true);
  }
}, 35_000);

test("two stalled fake children produce a typed terminal stall", async () => {
  const attempts: number[] = [];
  const result = await retryStalledInstall(async (attempt) => {
    attempts.push(attempt);
    return { exitCode: 137, stalled: true };
  });
  expect(attempts).toEqual([1, 2]);
  expect(result).toEqual({ exitCode: 137, stalled: true, retried: true });
});

test("initial recording failures clean up before install monitoring starts", async () => {
  const root = mkdtempSync(
    path.join(tmpdir(), "ci-install-initial-recording-"),
  );
  roots.push(root);
  const recordingError = new Error("installer log cannot be initialized");
  let attempts = 0;
  let kills = 0;
  let activeTimers = 0;
  let exitCode: number | null = null;
  const exit = Promise.withResolvers<number>();

  const attempt = runLoggedInstall({
    command: ["fake-install"],
    logFile: path.join(root, "install.log"),
    record: () => {
      throw recordingError;
    },
    scheduleInterval: () => {
      activeTimers += 1;
      return () => {
        activeTimers -= 1;
      };
    },
    spawn: () => {
      attempts += 1;
      return {
        pid: 123,
        stdout: new ReadableStream<Uint8Array>(),
        stderr: new ReadableStream<Uint8Array>(),
        exited: exit.promise,
        get exitCode() {
          return exitCode;
        },
        signalCode: null,
        kill: () => {
          kills += 1;
          exitCode = 137;
          exit.resolve(exitCode);
        },
      };
    },
  });

  expect(await rejectionOf(attempt)).toBe(recordingError);
  expect(attempts).toBe(1);
  expect(kills).toBe(1);
  expect(activeTimers).toBe(0);
});

test("recording failures clean up the active install attempt", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ci-install-recording-"));
  roots.push(root);
  const recordingError = new Error("installer log is full");
  let attempts = 0;
  let kills = 0;
  let probes = 0;
  let probeSettled = false;
  let exitCode: number | null = null;
  const exit = Promise.withResolvers<number>();
  const probe = Promise.withResolvers<undefined>();
  let fireTimer: () => void = () => undefined;
  let timerActive = false;
  let now = 0;
  const timerCancelled = Promise.withResolvers<undefined>();
  let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      stdoutController = controller;
    },
  });
  const stderr = new ReadableStream<Uint8Array>();
  let writes = 0;
  const recordingFailed = Promise.withResolvers<undefined>();

  const attempt = runLoggedInstall({
    command: ["fake-install"],
    logFile: path.join(root, "install.log"),
    budgetMs: 1000,
    stallMs: 10,
    progressRoots: [],
    now: () => now,
    record: (descriptor, chunk) => {
      writes += 1;
      if (writes === 2) {
        recordingFailed.resolve(undefined);
        throw recordingError;
      }
      writeFileSync(descriptor, chunk);
    },
    sampleStore: async (_roots, active) => {
      probes += 1;
      await probe.promise;
      expect(active?.()).toBe(false);
      probeSettled = true;
      return { signature: "", newest: 0 };
    },
    scheduleInterval: (callback) => {
      timerActive = true;
      fireTimer = () => {
        if (timerActive) {
          return callback();
        }
      };
      return () => {
        timerActive = false;
        timerCancelled.resolve(undefined);
      };
    },
    spawn: () => {
      attempts += 1;
      return {
        pid: 123,
        stdout,
        stderr,
        exited: exit.promise,
        get exitCode() {
          return exitCode;
        },
        signalCode: null,
        kill: () => {
          kills += 1;
          exitCode = 137;
          exit.resolve(exitCode);
        },
      };
    },
  });

  now = 5;
  fireTimer();
  stdoutController?.enqueue(Buffer.from("first installer chunk"));
  await recordingFailed.promise;
  await timerCancelled.promise;
  probe.resolve(undefined);
  expect(await rejectionOf(attempt)).toBe(recordingError);

  expect(attempts).toBe(1);
  expect(kills).toBe(1);
  expect(probeSettled).toBe(true);
  const probesAfterRejection = probes;
  expect(timerActive).toBe(false);
  fireTimer();
  expect(probes).toBe(probesAfterRejection);
});

test.each([0, 7])(
  "verbose installer output stays complete in the artifact with bounded console output (exit %i)",
  async (exitCode) => {
    const root = mkdtempSync(path.join(tmpdir(), "ci-install-verbose-"));
    roots.push(root);
    const logFile = path.join(root, "install.log");
    const consoleOutput: string[] = [];
    expect(
      await runLoggedInstall({
        command: [
          process.execPath,
          "-e",
          `console.log("begin evidence"); console.log("verbose extraction\\n".repeat(10000)); console.error("last diagnostic"); process.exit(${exitCode})`,
        ],
        logFile,
        report: (message) => {
          consoleOutput.push(message);
        },
      }),
    ).toBe(exitCode);
    const artifact = readFileSync(logFile, "utf-8");
    expect(artifact).not.toContain("class=install-signal");
    expect(artifact).toContain("signal none;");
    expect(artifact).toContain("begin evidence");
    expect(artifact).toContain("last diagnostic");
    expect(artifact.match(/verbose extraction/gu)).toHaveLength(10_000);
    expect(artifact.match(/Install started/gu)).toHaveLength(1);
    const reported = consoleOutput.join("");
    expect(reported).not.toContain("class=install-signal");
    expect(reported).toContain("Install started;");
    expect(reported).toContain(`Install finished; exit ${exitCode};`);
    expect(reported.length).toBeLessThan(5000);
    expect(reported).not.toContain("begin evidence");
    if (exitCode !== 0) {
      expect(reported).toContain("Installer log tail:");
    } else {
      expect(reported).not.toContain("verbose extraction");
    }
  },
);

test("progress gaps just under the stall window are not killed", () => {
  expect(INSTALL_STALL_MS).toBe(60_000);
  let now = 0;
  const events: string[] = [];
  const monitor = createInstallWatchdog({
    budgetMs: 90,
    stallMs: INSTALL_STALL_MS,
    now: () => now,
    warn: () => {
      events.push("warning");
    },
    kill: () => {
      events.push("install-stall");
    },
  });
  for (
    now = INSTALL_STALL_MS - 1;
    now <= INSTALL_STALL_MS * 5;
    now += INSTALL_STALL_MS - 1
  ) {
    monitor.progress();
    monitor.tick();
  }
  monitor.finish();
  expect(events).toEqual(["warning"]);
  expect(monitor.wasStalled()).toBe(false);
});

test.each([
  { captureError: undefined, expectedEvidence: "ps state evidence" },
  {
    captureError: new Error("inspection unavailable"),
    expectedEvidence: "inspection unavailable",
  },
])(
  "stall evidence is reported before kill and capture failures still retry",
  async ({ captureError, expectedEvidence }) => {
    const root = mkdtempSync(path.join(tmpdir(), "ci-install-stall-evidence-"));
    roots.push(root);
    const events: string[] = [];
    let attempts = 0;
    const install = runLoggedInstall({
      command: ["fake-install"],
      logFile: path.join(root, "install.log"),
      budgetMs: 20,
      stallMs: 20,
      progressRoots: [path.join(root, "store")],
      report: (message) => {
        events.push(`report:${message}`);
      },
      inspectProcess: async () => {
        if (captureError !== undefined) {
          throw captureError;
        }
        return "ps state evidence\n";
      },
      sampleStore: async () => ({ signature: "unchanged", newest: 0 }),
      spawn: () => {
        attempts += 1;
        let exitCode: number | null = null;
        const exited = Promise.withResolvers<number>();
        let stdoutController:
          ReadableStreamDefaultController<Uint8Array> | undefined;
        let stderrController:
          ReadableStreamDefaultController<Uint8Array> | undefined;
        return {
          pid: 100 + attempts,
          stdout: new ReadableStream<Uint8Array>({
            start: (controller) => {
              stdoutController = controller;
            },
          }),
          stderr: new ReadableStream<Uint8Array>({
            start: (controller) => {
              stderrController = controller;
            },
          }),
          exited: exited.promise,
          get exitCode() {
            return exitCode;
          },
          signalCode: null,
          kill: () => {
            events.push("kill");
            exitCode = 137;
            stdoutController?.close();
            stderrController?.close();
            exited.resolve(exitCode);
          },
        };
      },
    });
    expect(await install).toBe(137);
    expect(attempts).toBe(2);
    const evidenceIndexes = events
      .map((event, index) =>
        event.startsWith("report:::group::") && event.includes(expectedEvidence)
          ? index
          : -1,
      )
      .filter((index) => index >= 0);
    const killIndexes = events
      .map((event, index) => (event === "kill" ? index : -1))
      .filter((index) => index >= 0);
    expect(evidenceIndexes).toHaveLength(2);
    expect(killIndexes).toHaveLength(2);
    expect(evidenceIndexes[0]).toBeLessThan(killIndexes[0] ?? -1);
    expect(evidenceIndexes[1]).toBeLessThan(killIndexes[1] ?? -1);
  },
);

test.each(["record-failure", "report-failure", "completed"] as const)(
  "stall inspection preserves cleanup and the installer outcome: %s",
  async (scenario) => {
    const root = mkdtempSync(path.join(tmpdir(), "ci-install-inspection-"));
    roots.push(root);
    const loggingError = new Error("stall evidence cannot be written");
    const evidenceReported = Promise.withResolvers<undefined>();
    const inspected = Promise.withResolvers<string>();
    const inspectionStarted = Promise.withResolvers<undefined>();
    const exited = Promise.withResolvers<number>();
    let exitCode: number | null = null;
    let kills = 0;
    let attempts = 0;
    let now = 100;
    let tick: () => void = () => undefined;
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const stdout = new ReadableStream<Uint8Array>({
      start: (controller) => {
        streams.push(controller);
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      start: (controller) => {
        streams.push(controller);
      },
    });
    const finish = (code: number) => {
      if (exitCode !== null) {
        return;
      }
      exitCode = code;
      for (const controller of streams) {
        controller.close();
      }
      exited.resolve(code);
    };
    const failEvidence = (message: string) => {
      if (!message.startsWith("::group::Stalled install")) {
        return;
      }
      evidenceReported.resolve(undefined);
      throw loggingError;
    };
    const install = runLoggedInstall({
      command: ["fake-install"],
      logFile: path.join(root, "install.log"),
      budgetMs: 1000,
      stallMs: 10,
      now: () => now,
      progressRoots: [],
      record: (descriptor, chunk) => {
        if (scenario === "record-failure") {
          failEvidence(Buffer.from(chunk).toString());
        }
        writeFileSync(descriptor, chunk);
      },
      report: scenario === "report-failure" ? failEvidence : () => undefined,
      sampleStore: async () => ({ signature: "unchanged", newest: 0 }),
      inspectProcess: async () => {
        inspectionStarted.resolve(undefined);
        return inspected.promise;
      },
      scheduleInterval: (callback) => {
        tick = callback;
        return () => undefined;
      },
      spawn: () => {
        attempts += 1;
        if (attempts > 1) {
          return {
            pid: 124,
            stdout: new ReadableStream<Uint8Array>({
              start: (controller) => controller.close(),
            }),
            stderr: new ReadableStream<Uint8Array>({
              start: (controller) => controller.close(),
            }),
            exited: Promise.resolve(7),
            exitCode: 7,
            signalCode: null,
            kill: () => undefined,
          };
        }
        return {
          pid: 123,
          stdout,
          stderr,
          exited: exited.promise,
          get exitCode() {
            return exitCode;
          },
          signalCode: null,
          kill: () => {
            kills += 1;
            finish(137);
          },
        };
      },
    });
    const outcome = install.then(
      (code) => ({ status: "completed", code }) as const,
      (error: unknown) => ({ status: "failed", error }) as const,
    );
    now = 110;
    tick();
    await inspectionStarted.promise;
    if (scenario === "completed") {
      finish(0);
    }
    inspected.resolve("process evidence\n");
    if (scenario !== "completed") {
      await evidenceReported.promise;
      try {
        expect(kills).toBe(1);
      } finally {
        finish(137);
      }
      expect(await outcome).toEqual({ status: "failed", error: loggingError });
      expect(attempts).toBe(1);
      return;
    }
    expect(await outcome).toEqual({ status: "completed", code: 0 });
    expect(kills).toBe(0);
    expect(attempts).toBe(1);
  },
);

test("silent hangs warn then emit exactly one stall kill (fake clock)", () => {
  let now = 0;
  const events: string[] = [];
  const monitor = createInstallWatchdog({
    budgetMs: 90,
    stallMs: 120,
    now: () => now,
    warn: () => {
      events.push("warning");
    },
    kill: () => {
      events.push("install-stall");
    },
  });
  now = 90;
  monitor.tick();
  now = 119;
  monitor.tick();
  expect(events).toEqual(["warning"]);
  now = 120;
  monitor.tick();
  now = 500;
  monitor.tick();
  expect(events).toEqual(["warning", "install-stall"]);
  expect(monitor.wasStalled()).toBe(true);
});

test("file extraction and growing downloads count as progress without installer output", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ci-install-progress-"));
  roots.push(root);
  const initial = await installStoreProgress([root]);
  mkdirSync(path.join(root, "package"));
  const file = path.join(root, "package/download");
  writeFileSync(file, "partial");
  const extracted = await installStoreProgress([root]);
  expect(extracted.signature).not.toBe(initial.signature);
  writeFileSync(file, "complete download");
  expect((await installStoreProgress([root])).signature).not.toBe(
    extracted.signature,
  );
});

test.each(["hit", "cold"] as const)(
  "a progressing child succeeds after its %s warning budget",
  async (restoreOutcome) => {
    const root = mkdtempSync(path.join(tmpdir(), "ci-install-slow-"));
    roots.push(root);
    const messages: string[] = [];
    const result = await runLoggedInstall({
      command: [
        process.execPath,
        "-e",
        'const timer = setInterval(() => console.log("extracting"), 10); setTimeout(() => { clearInterval(timer); process.exit(0); }, 100)',
      ],
      logFile: path.join(root, "install.log"),
      budgetMs: 20,
      stallMs: 1000,
      restoreOutcome,
      storeKey: restoreOutcome === "hit" ? "test-key" : undefined,
      progressRoots: [],
      report: (message) => {
        messages.push(message);
      },
    });
    expect(result).toBe(0);
    expect(messages.join("")).toContain("::warning title=install-budget::");
    expect(messages.join("")).toContain(
      `restore=${restoreOutcome} key=${restoreOutcome === "hit" ? "test-key" : "uncached:filtered-install"}`,
    );
    expect(messages.join("")).not.toContain("class=install-stall");
  },
);

test("silent extraction continues beyond the stall interval while files change", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ci-install-silent-"));
  roots.push(root);
  const store = path.join(root, "store");
  mkdirSync(store);
  const messages: string[] = [];
  expect(
    await runLoggedInstall({
      command: [
        process.execPath,
        "-e",
        'const fs = require("node:fs"); let bytes = ""; const timer = setInterval(() => { bytes += "x"; fs.writeFileSync(process.argv.at(-1), bytes); }, 30); setTimeout(() => { clearInterval(timer); process.exit(0); }, 1000)',
        path.join(store, "download"),
      ],
      logFile: path.join(root, "install.log"),
      budgetMs: 20,
      stallMs: 300,
      progressRoots: [store],
      report: (message) => {
        messages.push(message);
      },
    }),
  ).toBe(0);
  expect(messages.join("")).toContain("::warning");
  expect(messages.join("")).not.toContain("class=install-stall");
});

test("external installer termination preserves the platform signal evidence", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ci-install-signal-"));
  roots.push(root);
  const messages: string[] = [];
  expect(
    await runLoggedInstall({
      command: [process.execPath, "-e", 'process.kill(process.pid, "SIGTERM")'],
      logFile: path.join(root, "install.log"),
      progressRoots: [],
      report: (message) => {
        messages.push(message);
      },
    }),
  ).not.toBe(0);
  const reported = messages.join("");
  expect(reported).not.toContain("class=install-stall");
  if (process.platform === "win32") {
    // Windows Bun reports self-SIGTERM as an ordinary exit without signal metadata.
    expect(reported).toContain("Install finished; exit 1; signal none;");
    expect(reported).not.toContain("class=install-signal");
    return;
  }
  expect(reported).toContain("kind=infra class=install-signal");
  expect(reported).toContain("signal=SIGTERM");
});
