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
import { setImmediate } from "node:timers/promises";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  createInstallWatchdog,
  INSTALL_STALL_MS,
  installStoreProgress,
  installWarningBudgetMs,
  parseInstallRestoreOutcome,
  retryInstall,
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

test("a failed installer records both output streams and exits without retrying", async () => {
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
});

test("a stalled attempt waits for backoff before retrying once", async () => {
  const events: string[] = [];
  const result = await retryInstall(
    async (attempt) => {
      events.push(`attempt ${attempt}`);
      return attempt === 1
        ? { exitCode: 137, failure: "stall" }
        : { exitCode: 0, failure: "none" };
    },
    async (failure) => {
      await Promise.resolve();
      events.push(`${failure} backoff complete`);
    },
  );
  expect(events).toEqual(["attempt 1", "stall backoff complete", "attempt 2"]);
  expect(result).toEqual({
    exitCode: 0,
    failure: "none",
    retriedAfter: "stall",
  });
});

test("two stalled fake children produce a typed terminal stall", async () => {
  const attempts: number[] = [];
  const result = await retryInstall(async (attempt) => {
    attempts.push(attempt);
    return { exitCode: 137, failure: "stall" };
  });
  expect(attempts).toEqual([1, 2]);
  expect(result).toEqual({
    exitCode: 137,
    failure: "stall",
    retriedAfter: "stall",
  });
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
        if (!timerActive) {
          return;
        }
        callback();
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
    const outcome = install
      .then((code) => ({ status: "completed", code }) as const)
      .catch((error: unknown) => ({ status: "failed", error }) as const);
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
    const root = mkdtempSync(path.join(tmpdir(), "ci-install-budget-"));
    roots.push(root);
    const messages: string[] = [];
    const budgetMs = 20;
    const extracted = Promise.withResolvers<undefined>();
    const exited = Promise.withResolvers<number>();
    let exitCode: number | null = null;
    const finish = (code: number) => {
      exitCode ??= code;
      exited.resolve(exitCode);
    };
    let now = 0;
    let poll: () => void = () => undefined;
    const install = runLoggedInstall({
      command: ["fake-install"],
      logFile: path.join(root, "install.log"),
      budgetMs,
      restoreOutcome,
      storeKey: restoreOutcome === "hit" ? "test-key" : undefined,
      progressRoots: [],
      now: () => now,
      scheduleInterval: (callback) => {
        poll = callback;
        return () => {
          poll = () => undefined;
        };
      },
      record: (descriptor, chunk) => {
        writeFileSync(descriptor, chunk);
        if (Buffer.from(chunk).toString() === "extracting\n") {
          extracted.resolve(undefined);
        }
      },
      spawn: () => ({
        pid: 123,
        stdout: new Blob(["extracting\n"]).stream(),
        stderr: new Blob().stream(),
        exited: exited.promise,
        get exitCode() {
          return exitCode;
        },
        signalCode: null,
        kill: () => {
          finish(137);
        },
      }),
      report: (message) => {
        messages.push(message);
      },
    });
    try {
      await extracted.promise;
      now = budgetMs;
      poll();
      expect(messages.join("")).toContain("::warning title=install-budget::");
    } finally {
      finish(0);
    }
    expect(await install).toBe(0);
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
  const download = path.join(store, "download");
  let sample = await installStoreProgress([store]);
  const messages: string[] = [];
  const stallMs = 300;
  let now = 0;
  let pollInterval = 0;
  let poll: () => void = () => undefined;
  let exitCode: number | null = null;
  const exited = Promise.withResolvers<number>();
  const finish = (code: number) => {
    exitCode ??= code;
    exited.resolve(exitCode);
  };
  const install = runLoggedInstall({
    command: ["fake-install"],
    logFile: path.join(root, "install.log"),
    budgetMs: 20,
    stallMs,
    progressRoots: [store],
    now: () => now,
    sampleStore: async () => sample,
    scheduleInterval: (callback, milliseconds) => {
      poll = callback;
      pollInterval = milliseconds;
      return () => {
        poll = () => undefined;
      };
    },
    spawn: () => ({
      pid: 123,
      stdout: new Blob().stream(),
      stderr: new Blob().stream(),
      exited: exited.promise,
      get exitCode() {
        return exitCode;
      },
      signalCode: null,
      kill: () => {
        finish(137);
      },
    }),
    inspectProcess: async () => "fake install process",
    report: (message) => {
      messages.push(message);
    },
  });
  try {
    // Real filesystem progress, with watchdog time advancing only after I/O.
    for (const bytes of [1, 2, 3, 4, 5]) {
      await Bun.write(download, "x".repeat(bytes));
      sample = await installStoreProgress([store]);
      now += pollInterval;
      poll();
      await setImmediate();
    }
  } finally {
    finish(0);
  }

  expect(await install).toBe(0);
  expect(now).toBeGreaterThan(stallMs * 2);
  const reported = messages.join("");
  expect(reported).toContain("::warning title=install-budget::");
  expect(reported).not.toContain("class=install-stall");
  expect(reported).toContain(`max_progress_gap_ms=${pollInterval}\n`);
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
