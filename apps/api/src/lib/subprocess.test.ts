import { Result, TaggedError } from "better-result";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";
import { waitFor } from "@stll/test-kit";

import {
  SUBPROCESS_TERMINATION_REASON,
  SubprocessError,
} from "@/api/lib/errors/tagged-errors";
import { ZIP_NAME_CODE_PAGE_ENV } from "@/api/lib/files/zip-name-code-page";
import { errorFields } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import {
  classifySubprocessTermination,
  documentWorkerCommand,
  drainStreamTail,
  readProcessRss,
  spawnBinaryWorker,
  spawnWorker,
} from "@/api/lib/subprocess";

class WorkerCallError extends TaggedError("WorkerCallError")<{
  message: string;
  cause: unknown;
}> {}

const FIXTURES_DIR = path.resolve(import.meta.dir, "__fixtures__");
const ECHO_WORKER = path.resolve(FIXTURES_DIR, "echo-worker.ts");
const ENVIRONMENT_WORKER = path.resolve(FIXTURES_DIR, "env.ts");
const FAIL_WORKER = path.resolve(FIXTURES_DIR, "fail-worker.ts");
const SIGTERM_WORKER = path.resolve(FIXTURES_DIR, "sigterm-worker.ts");
const SLEEP_WORKER = path.resolve(FIXTURES_DIR, "sleep-worker.ts");
const STUBBORN_WORKER = path.resolve(FIXTURES_DIR, "stubborn-worker.ts");

describe("spawnWorker", () => {
  test("runs bundled document workers through the image launcher", () => {
    expect(
      documentWorkerCommand("/usr/local/bin/darkline", ["text", "-"]),
    ).toEqual([
      "/usr/local/bin/document-worker",
      "/usr/local/bin/darkline",
      "text",
      "-",
    ]);
    const bundle = "/app/runtime/workers/pdf-worker.js";
    expect(documentWorkerCommand(bundle, ["render"])).toEqual([
      "/usr/local/bin/document-worker",
      "run",
      "--no-env-file",
      bundle,
      "render",
    ]);
    expect(documentWorkerCommand(ECHO_WORKER, [])[0]).toBe("bun");
  });

  test("returns stdout on success", async () => {
    const result = await spawnWorker({
      workerPath: ECHO_WORKER,
      stdin: new Blob(["hello"]),
      timeoutMs: 5000,
    });

    expect(Result.isError(result)).toBe(false);
    if (!Result.isError(result)) {
      expect(result.value.trim()).toBe("hello");
    }
  });

  test("starts workers with a minimal environment", async () => {
    const result = await spawnWorker({
      workerPath: ENVIRONMENT_WORKER,
      stdin: new Blob([""]),
      timeoutMs: 5000,
    });

    expect(Result.isError(result)).toBe(false);
    if (!Result.isError(result)) {
      const childEnvironment: unknown = JSON.parse(result.value);
      expect(childEnvironment).toEqual(["PATH"]);
    }
  });

  test("adds only the declared variables it is given to that environment", async () => {
    const options = {
      [ZIP_NAME_CODE_PAGE_ENV]: "ibm852",
      PARENT_ONLY_OPTION: "fixture",
    } as const;
    const result = await spawnBinaryWorker({
      workerPath: ENVIRONMENT_WORKER,
      env: options,
      stdin: new Blob([""]),
      timeoutMs: 5000,
      maxOutputBytes: 1024,
    });

    const childEnvironment: unknown = JSON.parse(
      new TextDecoder().decode(result.unwrap()),
    );
    expect(childEnvironment).toEqual(["PATH", ZIP_NAME_CODE_PAGE_ENV]);
  });

  test("returns SubprocessError on non-zero exit", async () => {
    const result = await spawnWorker({
      workerPath: FAIL_WORKER,
      stdin: new Blob([""]),
      timeoutMs: 5000,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toBeInstanceOf(SubprocessError);
      if (result.error instanceof SubprocessError) {
        expect(result.error.exitCode).toBe(1);
      }
    }
  });

  test("classifies the timeout kill as a timeout termination", async () => {
    const result = await spawnWorker({
      workerPath: SLEEP_WORKER,
      stdin: new Blob([""]),
      timeoutMs: 500, // timeout under test
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toBeInstanceOf(SubprocessError);
      expect(result.error.termination).toEqual({
        reason: SUBPROCESS_TERMINATION_REASON.timeout,
        signalCode: "SIGTERM",
      });
    }
  });

  test("a failed worker names how it ended in the failure record, not only its type", async () => {
    const [exited, timedOut] = await Promise.all([
      spawnWorker({
        workerPath: FAIL_WORKER,
        stdin: new Blob([""]),
        timeoutMs: 5000,
      }),
      spawnWorker({
        workerPath: SLEEP_WORKER,
        stdin: new Blob([""]),
        timeoutMs: 500, // timeout under test
      }),
    ]);
    if (Result.isOk(exited) || Result.isOk(timedOut)) {
      throw new TypeError("both workers must fail");
    }
    const wrapped = new WorkerCallError({
      message: "The worker call failed",
      cause: timedOut.error,
    });

    expect(errorFields(readEvidence(exited.error))).toMatchObject({
      "error.type": "SubprocessError",
      "error.code": "exit_1",
    });
    expect(errorFields(readEvidence(wrapped))).toMatchObject({
      "error.cause.type": "SubprocessError",
      "error.cause.code": "timeout_SIGTERM",
    });
  });

  test("classifies a self-termination as an external termination", async () => {
    const result = await spawnWorker({
      workerPath: SIGTERM_WORKER,
      stdin: new Blob([""]),
      timeoutMs: 30_000,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toBeInstanceOf(SubprocessError);
      expect(result.error.termination).toEqual({
        reason: SUBPROCESS_TERMINATION_REASON.external,
        signalCode: "SIGTERM",
      });
    }
  });

  test("classifies a fatal signal as a crash", () => {
    expect(
      classifySubprocessTermination({
        callerAbort: false,
        memoryAbort: false,
        signalCode: "SIGABRT",
        timeoutAbort: false,
      }),
    ).toBe(SUBPROCESS_TERMINATION_REASON.crashed);
  });

  test.each([34, 35, 64])(
    "classifies unnamed signal %i as external",
    (signalCode) => {
      expect(
        classifySubprocessTermination({
          callerAbort: false,
          memoryAbort: false,
          signalCode,
          timeoutAbort: false,
        }),
      ).toBe(SUBPROCESS_TERMINATION_REASON.external);
    },
  );

  // The class this pins: a caller abort must kill the subprocess, not
  // leave it burning CPU until the hard timeout expires. The fixture
  // sleeps for ten minutes; the call must return in bounded time once
  // the signal fires.
  test("classifies caller cancellation and kills the subprocess promptly", async () => {
    const abort = new AbortController();
    const pending = spawnWorker({
      workerPath: SLEEP_WORKER,
      stdin: new Blob([""]),
      timeoutMs: 600_000,
      signal: abort.signal,
    });
    const cancelHandle = setImmediate(() => abort.abort());
    const result = await pending;
    clearImmediate(cancelHandle);

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toBeInstanceOf(SubprocessError);
      expect(result.error.termination?.reason).toBe(
        SUBPROCESS_TERMINATION_REASON.cancelled,
      );
    }
  });

  test("an already-aborted signal refuses to spawn at all", async () => {
    const abort = new AbortController();
    abort.abort();

    expect(
      await rejectionOf(
        spawnWorker({
          workerPath: SLEEP_WORKER,
          stdin: new Blob([""]),
          timeoutMs: 600_000,
          signal: abort.signal,
        }),
      ),
    ).toHaveProperty(
      "message",
      expect.stringContaining("The operation was aborted."),
    );
  });
});

describe("drainStreamTail", () => {
  const streamOf = (...chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });

  test("keeps the last bytes, starting at a whole character", async () => {
    const encoded = new TextEncoder().encode("prvni\nžluťoučký kůň");
    // Three bytes from the end lands inside "ů"; "ň" is the last two.
    expect(
      await drainStreamTail(
        streamOf(encoded.subarray(0, 4), encoded.subarray(4)),
        3,
      ),
    ).toBe("ň");
    expect(await drainStreamTail(streamOf(encoded), 6)).toBe("kůň");
  });

  test("names a tail that is not UTF-8 instead of guessing its letters", async () => {
    expect(
      await drainStreamTail(streamOf(new Uint8Array([0x61, 0xff, 0x62])), 64),
    ).toBe("(stderr is not UTF-8)");
  });
});

describe("spawnBinaryWorker", () => {
  test("classifies the timeout kill as a timeout termination", async () => {
    const result = await spawnBinaryWorker({
      workerPath: SLEEP_WORKER,
      stdin: new Blob([""]),
      timeoutMs: 500, // timeout under test
      maxOutputBytes: 1024,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toBeInstanceOf(SubprocessError);
      expect(result.error.termination).toEqual({
        reason: SUBPROCESS_TERMINATION_REASON.timeout,
        signalCode: "SIGTERM",
      });
    }
  });

  test("classifies a self-termination as an external termination", async () => {
    const result = await spawnBinaryWorker({
      workerPath: SIGTERM_WORKER,
      stdin: new Blob([""]),
      timeoutMs: 30_000,
      maxOutputBytes: 1024,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toBeInstanceOf(SubprocessError);
      expect(result.error.termination).toEqual({
        reason: SUBPROCESS_TERMINATION_REASON.external,
        signalCode: "SIGTERM",
      });
    }
  });
});

const errorOf = (result: Result<unknown, SubprocessError>) =>
  Result.isError(result) ? result.error : null;

describe("a worker that goes on when asked to stop", () => {
  let directory = "";
  let pidFile = "";

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "stubborn-worker-"));
    pidFile = path.join(directory, "pid");
  });

  afterEach(async () => {
    mock.restore();
    await rm(directory, { recursive: true });
  });

  const writtenPid = async () => {
    const file = Bun.file(pidFile);
    return (await file.exists()) ? Number(await file.text()) : 0;
  };

  test("is gone when its output passes the allowed size", async () => {
    const result = await spawnBinaryWorker({
      workerPath: STUBBORN_WORKER,
      args: [pidFile],
      stdin: new Blob([""]),
      timeoutMs: 60_000,
      maxOutputBytes: 1024,
    });

    expect(Result.isError(result)).toBe(true);
    expect(await readProcessRss(await writtenPid())).toEqual({
      type: "exited",
    });
  });

  test("answers with the first error when the request to stop fails", async () => {
    const child = Bun.spawn(["bun", "run", "--no-env-file", ECHO_WORKER], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    await child.exited;
    const kill = spyOn(Object.getPrototypeOf(child), "kill");
    kill.mockImplementationOnce(() => {
      throw new TypeError("the request to stop failed");
    });

    const error = errorOf(
      await spawnBinaryWorker({
        workerPath: STUBBORN_WORKER,
        args: [pidFile],
        stdin: new Blob([""]),
        timeoutMs: 60_000,
        maxOutputBytes: 1024,
      }),
    );

    expect(kill).toHaveBeenCalledTimes(2);
    expect(error?.message).toBe("Worker output exceeded the allowed size");
    // Both failures reach the log.
    expect(error?.cause).toMatchObject({
      errors: [
        { message: "Worker output exceeded the allowed size" },
        { cause: { message: "the request to stop failed" } },
      ],
    });
    expect(await readProcessRss(await writtenPid())).toEqual({
      type: "exited",
    });
  });

  test.each([
    [
      "spawnWorker",
      async (signal: AbortSignal) =>
        errorOf(
          await spawnWorker({
            workerPath: STUBBORN_WORKER,
            args: [pidFile],
            stdin: new Blob([""]),
            timeoutMs: 60_000,
            signal,
          }),
        ),
    ],
    [
      "spawnBinaryWorker",
      async (signal: AbortSignal) =>
        errorOf(
          await spawnBinaryWorker({
            workerPath: STUBBORN_WORKER,
            args: [pidFile],
            stdin: new Blob([""]),
            timeoutMs: 60_000,
            maxOutputBytes: 4096,
            signal,
          }),
        ),
    ],
  ])("is gone when the caller cancels %s", async (_name, run) => {
    const abort = new AbortController();
    const pending = run(abort.signal);
    const pid = await waitFor(async () => (await writtenPid()) || undefined, {
      description: "the worker to run",
    });
    abort.abort();
    const error = await pending;

    expect(error?.termination).toEqual({
      reason: SUBPROCESS_TERMINATION_REASON.cancelled,
      signalCode: "SIGKILL",
    });
    expect(await readProcessRss(pid)).toEqual({ type: "exited" });
  });
});

describe("a worker that cannot start", () => {
  // Bun.spawn throws for an argument with a NUL byte, as it does when the
  // OS refuses the launch (EMFILE, EAGAIN): the same path, reachable here.
  const UNSTARTABLE_WORKER = `${ECHO_WORKER}\0`;

  test.each([
    [
      "spawnWorker",
      async () =>
        errorOf(
          await spawnWorker({
            workerPath: UNSTARTABLE_WORKER,
            stdin: new Blob([""]),
            timeoutMs: 5000,
          }),
        ),
    ],
    [
      "spawnBinaryWorker",
      async () =>
        errorOf(
          await spawnBinaryWorker({
            workerPath: UNSTARTABLE_WORKER,
            stdin: new Blob([""]),
            timeoutMs: 5000,
            maxOutputBytes: 1024,
          }),
        ),
    ],
  ])("%s returns the launch failure as its error", async (_name, run) => {
    const error = await run();

    expect(error).toBeInstanceOf(SubprocessError);
    expect(error?.code).toBe("no_exit");
  });
});

const GROW_WORKER = path.resolve(FIXTURES_DIR, "grow-worker.ts");
const MIB = 1024 * 1024;

describe("a worker's memory ceiling", () => {
  // The fixture grows to 1 GiB and then exits 0, so only the ceiling can
  // turn its run into a failure.
  test("kills a worker past it and fails as a memory termination", async () => {
    const result = await spawnBinaryWorker({
      workerPath: GROW_WORKER,
      stdin: new Blob([""]),
      timeoutMs: 30_000,
      maxOutputBytes: 1024,
      maxRssBytes: 256 * MIB,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.termination).toEqual({
        reason: SUBPROCESS_TERMINATION_REASON.memory,
        signalCode: "SIGKILL",
      });
    }
  });

  test("leaves a worker under it alone", async () => {
    const result = await spawnWorker({
      workerPath: ECHO_WORKER,
      stdin: new Blob(["Rozsudek ze dne 12. 3. 2025"]),
      timeoutMs: 30_000,
      maxRssBytes: 256 * MIB,
    });

    expect(Result.isOk(result) && result.value.trim()).toBe(
      "Rozsudek ze dne 12. 3. 2025",
    );
  });

  test("reads another process's resident memory until it exits", async () => {
    const child = Bun.spawn(["bun", "run", "--no-env-file", SLEEP_WORKER], {
      stdout: "ignore",
      stderr: "ignore",
    });
    // Once Bun has loaded it holds its runtime, megabytes; no host gives a
    // sleeping one a gigabyte.
    const running = await waitFor(
      async () => {
        const rss = await readProcessRss(child.pid);
        return rss.type === "resident" && rss.bytes > MIB
          ? rss.bytes
          : undefined;
      },
      { description: "the child's runtime to load" },
    );
    child.kill();
    await child.exited;

    expect(running).toBeLessThan(1024 * MIB);
    // Gone, which is not the same answer as a read that failed.
    expect(await readProcessRss(child.pid)).toEqual({ type: "exited" });
  });
});
