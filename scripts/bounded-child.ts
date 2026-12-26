import { Result } from "better-result";

import { settledWithin, WaitTimeoutError } from "@stll/test-kit";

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
  try {
    const [exitCode] = await settledWithin(
      Promise.all([
        child.exited,
        collect(child.stdout, (text) => {
          printed.stdout += text;
        }),
        collect(child.stderr, (text) => {
          printed.stderr += text;
        }),
      ]),
      {
        description,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      },
    );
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
    // The group is gone when every process in it ended.
    Result.try(() => process.kill(-child.pid, "SIGKILL"));
  }
};
