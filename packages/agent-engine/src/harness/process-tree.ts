import { Result, TaggedError } from "better-result";
import { closeSync, existsSync } from "node:fs";
import path from "node:path";

import {
  goneWithin,
  inSession,
  sessionMembers,
  signal,
} from "./process-session";
import { createProcessJob } from "./windows-process-job";

/**
 * A harness CLI and every process it starts, ended together.
 *
 * On macOS and Linux the CLI starts a session of its own (`setsid`) and
 * leads its process group. Ending the tree signals that group and every
 * other process still in the session: a stop, an interrupt, the turn's end
 * or the holder's own exit ends the shells, scripts and browsers an agent
 * started, not only the CLI. The session also holds what left the group but
 * not the session: Codex runs each command in a process group of its own,
 * and a background job outlives the shell that started it. A process that
 * starts a session of its own (`setsid`, a daemon detaching from its
 * terminal) is not reached.
 *
 * A watcher in the CLI's group holds a pipe whose other end only the holder
 * has. When the holder goes away without ending the tree (a crash, a
 * SIGKILL), the pipe closes and the watcher ends the CLI's group itself, and
 * starts what ends the rest of the session (`session-ender.ts`), which a
 * shell cannot list on macOS.
 *
 * Windows has no process groups or sessions to signal. There every CLI is put
 * into a job object of its own (`windows-process-job.ts`) and the kernel
 * keeps everything it starts in it, whose parent exited included. The tree is
 * ended with `taskkill /T /F` while the CLI still runs, which also reaches a
 * process that left the job while its chain of parents is intact, and then by
 * ending the job. Without a job (it could not be made) only `taskkill` is
 * left. The CLI joins its job right after it started, since Bun cannot start
 * it suspended: a process it starts before that is not in the job and is
 * reached by `taskkill` alone. When the holder itself goes away, the desktop
 * ends the job it put the holder in, which this one is nested in.
 *
 * The group watcher follows the one t3code (MIT,
 * https://github.com/pingdotgg/t3code) wraps its Claude Code process in
 * (`spawnClaudeProcessGroup`), reimplemented here.
 */

/**
 * Run as `/bin/sh -c <script> stella-harness <grace seconds> <ender> <ender
 * entry or nothing> <command...>`: starts the watcher in the background, then
 * becomes the CLI (same pid, so the group's id is the CLI's pid). The watcher blocks on fd 3 until the
 * holder's end closes; it then ignores SIGTERM itself, sends it to its group
 * (`-$$`: the group the CLI leads, never the holder's), and sends SIGKILL
 * once the grace passes. The ender does the same to the session's other
 * groups meanwhile; the watcher does not wait for it, so one that cannot
 * start or stalls costs the group nothing. It starts in `/`, since Bun reads
 * settings from the folder it starts in and the CLI's is the agent's to
 * write. Until the holder is gone the watcher ends with the group like any
 * member. The CLI does not inherit fd 3, so only the holder keeps the pipe
 * open.
 */
const GROUP_WATCH_SCRIPT = [
  'grace="$1"; ender="$2"; entry="$3"',
  "shift 3",
  `{ read -r _ <&3; trap '' TERM; kill -TERM -$$; cd /; "$ender" \${entry:+"$entry"} --end-session "$$" --grace-seconds "$grace" 3<&- & /bin/sleep "$grace"; kill -KILL -$$; } </dev/null >/dev/null 2>&1 &`,
  'exec "$@" 3<&-',
].join("\n");

type HarnessChild = Bun.Subprocess<"pipe", "pipe", "ignore" | "pipe">;

export type HarnessProcessTree = {
  /** The CLI: its stdio is the harness's protocol. */
  readonly child: HarnessChild;
  /**
   * End every process of the tree: SIGTERM, then SIGKILL once `terminateMs`
   * passes with one still running. Settles once none is left, or once the
   * wait after SIGKILL ran out too. Every call returns the same ending.
   */
  end: () => Promise<void>;
};

type SpawnHarnessProcessTreeOptions = {
  command: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  /** How long the tree gets to exit on SIGTERM before SIGKILL. */
  terminateMs: number;
  /** Pipe stderr for bounded in-memory error classification (never logged). */
  captureStderr?: boolean | undefined;
};

/** Why a harness process could not be started. */
export class HarnessSpawnError extends TaggedError("HarnessSpawnError")<{
  reason: "not_found" | "refused";
  message: string;
  cause?: unknown;
}> {}

/**
 * The executable as `Bun.spawn` would find it with this environment, so a
 * missing CLI is refused when it is started, not later by the shell that
 * would run it.
 */
const resolveExecutable = (
  executable: string | undefined,
  { cwd, env }: { cwd: string; env: Readonly<Record<string, string>> },
): Result<string, HarnessSpawnError> => {
  const searchPath = env["PATH"];
  // A name Bun cannot look up at all (one too long for a path, say) is as
  // missing as one it looked up and did not find.
  const resolved =
    executable === undefined || executable === ""
      ? null
      : Result.try(() =>
          Bun.which(
            executable,
            searchPath === undefined ? { cwd } : { cwd, PATH: searchPath },
          ),
        ).unwrapOr(null);
  return resolved === null
    ? Result.err(
        new HarnessSpawnError({
          reason: "not_found",
          message: "Executable not found",
        }),
      )
    : Result.ok(resolved);
};

/** A spawn the operating system refused. */
const refused = (cause: unknown) =>
  new HarnessSpawnError({
    reason: "refused",
    message: "The harness process could not be started.",
    cause,
  });

const once = (work: () => Promise<void>) => {
  const started: { ending: Promise<void> | null } = { ending: null };
  return async () => {
    started.ending ??= work();
    await started.ending;
  };
};

/**
 * What ends the rest of an orphaned session: this program again, in its mode
 * for it. In development and tests Bun runs the ender's own file; a compiled
 * sidecar holds no such file and is its own entry point.
 */
const sessionEnder = () => {
  const source = path.join(import.meta.dir, "session-ender.ts");
  return {
    executable: process.execPath,
    entry: existsSync(source) ? source : "",
  };
};

const spawnSession = ({
  command,
  cwd,
  env,
  terminateMs,
  captureStderr = false,
}: SpawnHarnessProcessTreeOptions): Result<
  HarnessProcessTree,
  HarnessSpawnError
> => {
  const [executable, ...args] = command;
  const resolved = resolveExecutable(executable, { cwd, env });
  if (Result.isError(resolved)) {
    return resolved;
  }
  const graceSeconds = Math.max(1, Math.ceil(terminateMs / 1000));
  const ender = sessionEnder();
  const started = Result.try(() =>
    Bun.spawn(
      [
        "/bin/sh",
        "-c",
        GROUP_WATCH_SCRIPT,
        "stella-harness",
        String(graceSeconds),
        ender.executable,
        ender.entry,
        resolved.value,
        ...args,
      ],
      {
        cwd,
        env: { ...env },
        // `setsid`: the CLI leads a new session and process group.
        detached: true,
        // Harness logs may carry account details, so stderr is dropped. Fd 3
        // is the watcher's pipe.
        stdio: ["pipe", "pipe", captureStderr ? "pipe" : "ignore", "pipe"],
      },
    ),
  );
  if (Result.isError(started)) {
    return Result.err(refused(started.error.cause));
  }
  const spawned = started.value;
  const child: HarnessChild = spawned;
  const watch = spawned.stdio[3];
  // The session's id and the group's are the CLI's pid.
  const leader = child.pid;
  const alive = async () => {
    const members = await sessionMembers(leader);
    // Unlisted, the group answers for itself; a zombie member keeps
    // answering, which errs towards SIGKILL.
    return members.type === "listed"
      ? members.members.length > 0
      : signal(-leader, 0);
  };
  const signalTree = async (sent: NodeJS.Signals) => {
    // The group in one call, so a member that forks meanwhile is not missed.
    signal(-leader, sent);
    const members = await sessionMembers(leader);
    if (members.type === "unlisted") {
      return;
    }
    for (const { pid } of members.members) {
      // Checked again right before: a member that exited since the listing
      // may have left its pid to a process outside the session.
      if (pid !== process.pid && inSession(pid, leader)) {
        signal(pid, sent);
      }
    }
  };
  const end = once(async () => {
    await signalTree("SIGTERM");
    if (!(await goneWithin(alive, terminateMs))) {
      // Repeated until none is left: a member outside the group may fork
      // between a listing and its signal.
      await goneWithin(async () => {
        if (!(await alive())) {
          return false;
        }
        await signalTree("SIGKILL");
        return true;
      }, terminateMs);
    }
    // The watcher went with the group: closing its pipe now cannot make it
    // signal a group id that was reused.
    if (typeof watch === "number") {
      // A pipe that is closed already needs nothing more.
      Result.try(() => {
        closeSync(watch);
      }).unwrapOr(undefined);
    }
  });
  return Result.ok({ child, end });
};

/** End the processes whose chain of parents leads to `pid`, while it runs. */
const taskkill = async (pid: number, limitMs: number) => {
  const tree = Result.try(() =>
    Bun.spawn(["taskkill", "/PID", String(pid), "/T", "/F"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    }),
  );
  if (Result.isError(tree)) {
    return;
  }
  const finished = await goneWithin(
    () => tree.value.exitCode === null,
    limitMs,
  );
  if (!finished) {
    // Nothing outlives the ending, its own helper included.
    tree.value.kill("SIGKILL");
  }
};

const spawnWindowsTree = ({
  command,
  cwd,
  env,
  terminateMs,
  captureStderr = false,
}: SpawnHarnessProcessTreeOptions): Result<
  HarnessProcessTree,
  HarnessSpawnError
> => {
  const started = Result.try(() =>
    Bun.spawn([...command], {
      cwd,
      env: { ...env },
      stdin: "pipe",
      stdout: "pipe",
      // Harness logs may carry account details; piped only for bounded in-memory classification.
      stderr: captureStderr ? "pipe" : "ignore",
      windowsHide: true,
    }),
  );
  if (Result.isError(started)) {
    return Result.err(refused(started.error.cause));
  }
  const child = started.value;
  // The child is not waited for yet, so its id is still its own.
  const job = createProcessJob(child.pid);
  const running = () => child.exitCode === null && child.signalCode === null;
  const end = once(async () => {
    if (running()) {
      await taskkill(child.pid, terminateMs);
      // The CLI itself, whatever taskkill managed.
      child.kill("SIGKILL");
    }
    if (Result.isOk(job)) {
      // What is left once the CLI exited, an orphan included.
      job.value.terminate();
      await goneWithin(job.value.occupied, terminateMs);
      job.value.close();
    }
    await goneWithin(running, terminateMs);
  });
  return Result.ok({ child, end });
};

/** Start `command` as the root of a tree that is ended as one. */
export const spawnHarnessProcessTree = (
  options: SpawnHarnessProcessTreeOptions,
): Result<HarnessProcessTree, HarnessSpawnError> =>
  process.platform === "win32"
    ? spawnWindowsTree(options)
    : spawnSession(options);
