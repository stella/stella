import { panic, Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createDetached } from "@stll/errors";
import { waitForExternalState } from "@stll/property-testing/external-state";

import { readFakeHarnessLog } from "../../scripts/fake-harness-peer";
import { PROTOCOL_LOG_OFF } from "../protocol-log";
import { startHarnessProcess } from "./harness-process";
import { endSession } from "./session-end";

const FAKE_SERVER = path.join(
  import.meta.dir,
  "../../scripts/fake-codex-app-server.ts",
);
const FAKE_HOLDER = path.join(
  import.meta.dir,
  "../../scripts/fake-harness-holder.ts",
);

/** A compile and the grace take seconds on a busy machine. */
const CRASH_TEST_MS = 30_000;

const cleanups: (() => void)[] = [];
const backgroundErrors: unknown[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  expect(backgroundErrors.splice(0)).toEqual([]);
});

/** Whether `pid` still runs: listed, and not a zombie waiting to be reaped. */
const runs = (pid: number) => {
  const listed = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const state = listed.stdout.toString().trim();
  return state !== "" && !state.startsWith("Z");
};

/**
 * Waits up to `ms` for none of `pids` to run; the ones still running. They
 * are other processes' children, so their end raises no event here.
 */
const stillRunning = async (pids: readonly number[], ms: number) =>
  await waitForExternalState({
    description: "every process of the harness's group ended",
    read: () => (pids.some(runs) ? null : []),
    intervalMs: 50,
    timeoutMs: ms,
    onTimeout: () => pids.filter(runs),
  });

/** A fresh folder with the fake's log, and the pids it reports spawning. */
const fakeLog = () => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-process-tree-"));
  const log = path.join(root, "fake.log");
  const spawned = () =>
    readFakeHarnessLog(log).flatMap((entry) =>
      typeof entry === "object" &&
      entry !== null &&
      "spawned" in entry &&
      typeof entry.spawned === "number"
        ? [entry.spawned]
        : [],
    );
  cleanups.push(() => {
    // Whatever a failed test left behind; each is a process this test made.
    for (const pid of spawned()) {
      Result.try(() => process.kill(pid, "SIGKILL"));
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, log, spawned };
};

/**
 * What the fake leaves behind, in the order it reports them: what stays in
 * its session, and last the one that left it on purpose (`setsid`), which no
 * ending reaches.
 */
const leftBehind = (spawned: () => number[]) => {
  const pids = spawned();
  // Plain, in its own group, orphaned, ignoring SIGTERM, and both.
  expect(pids).toHaveLength(6);
  expect(pids.filter(runs)).toEqual(pids);
  const [ownSession] = pids.slice(-1);
  return {
    inSession: pids.slice(0, -1),
    ownSession: ownSession ?? panic("the fake left no process"),
  };
};

/** The fake holder as one executable in `root`. */
const compiledHolder = async (root: string) => {
  const outfile = path.join(root, "fake-holder");
  const built = await Bun.build({
    entrypoints: [FAKE_HOLDER],
    compile: { outfile },
  });
  return built.success ? outfile : panic("the fake holder did not compile");
};

type StartHolderOptions = {
  command: readonly string[];
  root: string;
  log: string;
  scenario: string;
};

/** The fake holder of a harness that runs `scenario`, once that is up. */
const startHolder = async ({
  command,
  root,
  log,
  scenario,
}: StartHolderOptions) => {
  const holder = Bun.spawn(
    [...command, FAKE_SERVER, scenario, log, process.execPath],
    { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "inherit" },
  );
  cleanups.push(() => {
    holder.kill("SIGKILL");
  });
  const said = holder.stdout.getReader();
  const first = await said.read();
  expect(new TextDecoder().decode(first.value)).toBe("ready\n");
  said.releaseLock();
  return holder;
};

/** A process beside the harness, which no ending of the harness may touch. */
const startOutside = () => {
  const outside = Bun.spawn(["/bin/sleep", "600"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  cleanups.push(() => {
    outside.kill("SIGKILL");
  });
  return outside.pid;
};

/** The fake harness, leaving processes the ways agents' commands do. */
const startLeaving = (root: string, log: string) => {
  const ready = Promise.withResolvers<undefined>();
  const started = startHarnessProcess<number, Error>({
    command: [process.execPath, FAKE_SERVER, "leaves_processes"],
    cwd: root,
    env: { FAKE_HARNESS_LOG: log, PATH: process.env["PATH"] ?? "" },
    detached: createDetached((error) => {
      backgroundErrors.push(error);
    }),
    deadlines: { requestMs: 30_000, terminateMs: 300 },
    name: "fake-codex",
    protocol: { channel: "codex", log: PROTOCOL_LOG_OFF },
    unanswered: (_reason, message) => new Error(message),
    message: (value) => {
      if (
        typeof value === "object" &&
        value !== null &&
        "method" in value &&
        value.method === "fake/ready"
      ) {
        ready.resolve(undefined);
      }
    },
    violation: (message) => {
      backgroundErrors.push(message);
    },
    exit: () => undefined,
  });
  const harness = Result.isOk(started)
    ? started.value
    : panic("the fake harness did not start");
  return { harness, ready: ready.promise };
};

describe.skipIf(process.platform === "win32")(
  "a harness process ends with everything it started",
  () => {
    test("a stop ends its children, one in its own process group, an orphaned one, and one that ignores SIGTERM", async () => {
      const { root, log, spawned } = fakeLog();
      const { harness, ready } = startLeaving(root, log);
      const outside = startOutside();
      await ready;
      const { inSession, ownSession } = leftBehind(spawned);

      expect(await harness.kill()).toEqual({
        exitCode: null,
        signal: "SIGTERM",
      });
      // Gone once the stop settles, the one ignoring SIGTERM by SIGKILL.
      expect(inSession.filter(runs)).toEqual([]);
      expect([outside, ownSession].filter(runs)).toEqual([outside, ownSession]);
    });

    test("a harness that exits on its own takes what it started with it", async () => {
      const { root, log, spawned } = fakeLog();
      const { harness, ready } = startLeaving(root, log);
      const outside = startOutside();
      await ready;
      const { inSession, ownSession } = leftBehind(spawned);

      // A finished turn closes stdin and the harness exits by itself.
      harness.closeInput();
      expect(await harness.exited).toEqual({ exitCode: 0, signal: null });
      expect(inSession.filter(runs)).toEqual([]);
      expect([outside, ownSession].filter(runs)).toEqual([outside, ownSession]);
    });

    test("a process that leaves the group during the grace is ended with the session of a lost holder", async () => {
      const { root, log, spawned } = fakeLog();
      const holder = await startHolder({
        command: [process.execPath, FAKE_HOLDER],
        root,
        log,
        scenario: "leaves_group_on_term",
      });
      const pids = spawned();
      expect(pids).toHaveLength(1);
      expect(pids.filter(runs)).toEqual(pids);

      holder.kill("SIGKILL");
      await holder.exited;
      expect(await stillRunning(pids, 4000)).toEqual([]);
    });

    // Compiled, as the desktop ships it, the holder starts itself as the
    // ender; from source it starts the ender's own file.
    // timeout: one form compiles a program first; the ending is awaited.
    test.each(["source", "compiled"] as const)(
      "a holder run from %s that dies without ending its harness still has everything in its session ended",
      async (form) => {
        const { root, log, spawned } = fakeLog();
        const holder = await startHolder({
          command:
            form === "source"
              ? [process.execPath, FAKE_HOLDER]
              : [await compiledHolder(root)],
          root,
          log,
          scenario: "leaves_processes",
        });
        const outside = startOutside();
        const { inSession, ownSession } = leftBehind(spawned);
        const [cli] = readFakeHarnessLog(log);
        const cliPid =
          typeof cli === "object" &&
          cli !== null &&
          "startup" in cli &&
          typeof cli.startup === "object" &&
          cli.startup !== null &&
          "pid" in cli.startup &&
          typeof cli.startup.pid === "number"
            ? cli.startup.pid
            : null;
        expect(cliPid).not.toBeNull();

        // The agent can write its folder: settings there which would keep Bun
        // from starting must not reach the ender.
        await Bun.write(
          path.join(root, "bunfig.toml"),
          'preload = ["./not-there.ts"]\n',
        );
        // As a crash ends the sidecar: no stop runs, nothing is signalled.
        holder.kill("SIGKILL");
        await holder.exited;
        // Whatever ignores SIGTERM goes once the grace passes.
        expect(await stillRunning([cliPid ?? 0, ...inSession], 10_000)).toEqual(
          [],
        );
        expect([outside, ownSession].filter(runs)).toEqual([
          outside,
          ownSession,
        ]);
      },
      CRASH_TEST_MS,
    );

    test("the session ender refuses any session but the one it was started in by its leader", async () => {
      const outside = startOutside();
      const refusal = async (leader: string, graceSeconds = "1") => {
        const ended = await endSession({ leader, graceSeconds });
        return Result.isError(ended) ? ended.error.reason : "ended";
      };
      // Whatever id is named, a process beside this one or none at all,
      // nothing is signalled.
      expect(await refusal(String(outside))).toBe("not_ours");
      for (const leader of ["0", "1", "-1", "", " 42", "4e2"]) {
        expect(await refusal(leader)).toBe("usage");
      }
      for (const grace of ["", "0", "NaN", "-1", "3600"]) {
        expect(await refusal(String(outside), grace)).toBe("usage");
      }
      expect(runs(outside)).toBe(true);
    });

    test("a missing CLI is refused when it is started", () => {
      const { root } = fakeLog();
      const started = startHarnessProcess<number, Error>({
        command: [path.join(root, "no-such-cli")],
        cwd: root,
        env: { PATH: process.env["PATH"] ?? "" },
        detached: createDetached((error) => {
          backgroundErrors.push(error);
        }),
        deadlines: { requestMs: 1000, terminateMs: 300 },
        name: "missing",
        protocol: { channel: "codex", log: PROTOCOL_LOG_OFF },
        unanswered: (_reason, message) => new Error(message),
        message: () => undefined,
        violation: () => undefined,
        exit: () => undefined,
      });
      expect(Result.isError(started) && started.error.reason).toBe("not_found");
    });
  },
);
