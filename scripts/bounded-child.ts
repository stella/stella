import { Result } from "better-result";

import {
  type Clock,
  settledWithin,
  waitFor,
  WaitTimeoutError,
} from "@stll/test-kit";

/**
 * How long a killed group may take to end. It fits between a caller's guard
 * and the limit of its test, so the failure still prints.
 */
const STOP_LIMIT_MS = 200;

type BoundedChildOptions = {
  /** What the test waits for, phrased to finish "waiting for …". */
  description: string;
  command: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** What the child reads; it has no input without it. */
  stdin?: string;
  /** Only for a test whose own limit is longer than Bun's default. */
  timeoutMs?: number;
  /** What the test itself saw, added to the failure. */
  state?: () => string;
  /** Called with each piece of output once the helper has read it. */
  onStdout?: (text: string) => void;
  /** The time the guard reads; the real one without it. */
  clock?: Clock;
};

/** A killed process nobody has collected yet still counts as a member. */
const groupEnded = (groupId: number) => {
  if (Result.try(() => process.kill(-groupId, 0)).isErr()) {
    return true;
  }
  return Bun.spawnSync(["ps", "-A", "-o", "pgid=,stat="])
    .stdout.toString()
    .split("\n")
    .every((line) => {
      const [group, status] = line.trim().split(/\s+/u);
      return Number(group) !== groupId || status?.startsWith("Z") === true;
    });
};

type StopGroupOptions = {
  groupId: number;
  /** Settles when the child ended and its output closed. */
  ended: Promise<unknown>;
};

/**
 * Kills what is left of the group and waits for it to end, so that nothing
 * writes to a directory the test removes next. A group that needs longer
 * changes no result: the guard has already decided it. Processes end in real
 * time, so this never reads the clock of the caller.
 */
const stopGroup = async ({ groupId, ended }: StopGroupOptions) => {
  if (Result.try(() => process.kill(-groupId, "SIGKILL")).isErr()) {
    // Every process in the group had ended.
    return;
  }
  const description = `process group ${groupId} to end`;
  let givenUp = false;
  const stopped = async () => {
    await Promise.allSettled([ended]);
    await waitFor(() => (givenUp || groupEnded(groupId) ? true : undefined), {
      description,
    });
  };
  try {
    await settledWithin(stopped(), {
      description,
      timeoutMs: STOP_LIMIT_MS,
    });
  } catch (error) {
    if (!(error instanceof WaitTimeoutError)) {
      throw error;
    }
  } finally {
    givenUp = true;
  }
};

/**
 * Runs a child process to its end. One that does not end fails with what was
 * awaited and what it had printed, and its whole process group is stopped: a
 * descendant that holds an output pipe would otherwise keep the test waiting.
 */
export const runBoundedChild = async ({
  description,
  command,
  cwd,
  env,
  stdin,
  timeoutMs,
  state,
  onStdout,
  clock,
}: BoundedChildOptions) => {
  const child = Bun.spawn([...command], {
    ...(cwd === undefined ? {} : { cwd }),
    ...(env === undefined ? {} : { env }),
    detached: true,
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const printed = { stdout: "", stderr: "" };
  const collect = async (
    stream: ReadableStream<Uint8Array>,
    add: (text: string) => void,
  ) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      add(decoder.decode(chunk, { stream: true }));
    }
    add(decoder.decode());
  };
  const ended = Promise.all([
    child.exited,
    collect(child.stdout, (text) => {
      printed.stdout += text;
      onStdout?.(text);
    }),
    collect(child.stderr, (text) => {
      printed.stderr += text;
    }),
  ]);
  try {
    const [exitCode] = await settledWithin(ended, {
      description,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(clock === undefined ? {} : { clock }),
    });
    return { ...printed, exitCode };
  } catch (error) {
    if (error instanceof WaitTimeoutError) {
      error.message = [
        error.message,
        `Printed so far: ${JSON.stringify(printed)}`,
        ...(state === undefined ? [] : [state()]),
      ].join("\n");
    }
    throw error;
  } finally {
    await stopGroup({ groupId: child.pid, ended });
  }
};
