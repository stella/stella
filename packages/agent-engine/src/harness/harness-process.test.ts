import { panic, Result } from "better-result";
import { afterEach, describe, expect, jest, test } from "bun:test";

import { createDetached } from "@stll/errors";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { settledWithin } from "@stll/test-kit";

import { PROTOCOL_LOG_OFF, type ProtocolChannel } from "../protocol-log";
import {
  appendStderrTail,
  decodeStderrTail,
  type HarnessRequestProgress,
  startHarnessProcess,
  stderrTailSince,
} from "./harness-process";

const backgroundErrors: unknown[] = [];
afterEach(() => {
  expect(backgroundErrors.splice(0)).toEqual([]);
});

/** A harness that runs `script` in a shell, its handlers given here. */
const startShell = (
  script: string,
  handlers: {
    channel?: ProtocolChannel;
    captureStderr?: boolean;
    eofGraceMs?: number;
    message?: (value: unknown) => void;
    violation?: (message: string) => void;
    exit?: () => void;
  } = {},
) => {
  const started = startHarnessProcess<number, Error>({
    command: ["/bin/sh", "-c", script],
    cwd: "/",
    env: { PATH: process.env["PATH"] ?? "" },
    detached: createDetached((error) => {
      backgroundErrors.push(error);
    }),
    deadlines: {
      requestMs: 30_000,
      terminateMs: 300,
      eofGraceMs: handlers.eofGraceMs,
    },
    name: "fake-harness",
    protocol: { channel: handlers.channel ?? "codex", log: PROTOCOL_LOG_OFF },
    unanswered: (reason, message) => new Error(`${reason}: ${message}`),
    captureStderr: handlers.captureStderr,
    message: handlers.message ?? (() => undefined),
    violation: handlers.violation ?? (() => undefined),
    exit: handlers.exit ?? (() => undefined),
  });
  return Result.isOk(started)
    ? started.value
    : panic("the shell harness did not start");
};

describe.skipIf(process.platform === "win32")("a harness process", () => {
  test.each([
    {
      channel: "claude-code" as const,
      messages: [{ kind: "complete" }],
      violations: ["The harness wrote a message without a final newline."],
    },
    {
      channel: "codex" as const,
      messages: [{ kind: "complete" }, { kind: "trailing" }],
      violations: [],
    },
  ])(
    "applies $channel output framing when the process exits",
    async (expected) => {
      const messages: unknown[] = [];
      const violations: string[] = [];
      const harness = startShell(
        `printf '%s\n%s' '{"kind":"complete"}' '{"kind":"trailing"}'`,
        {
          channel: expected.channel,
          message: (value) => {
            messages.push(value);
          },
          violation: (message) => {
            violations.push(message);
          },
        },
      );
      expect(await harness.exited).toEqual({ exitCode: 0, signal: null });
      expect(messages).toEqual([...expected.messages]);
      expect(violations).toEqual([...expected.violations]);
    },
  );

  test("a message its handler throws on fails as a violation and ends the process", async () => {
    const violations: string[] = [];
    const harness = startShell('echo \'{"kind":"bad"}\'; exec sleep 30', {
      message: () => {
        throw new RangeError("out of range");
      },
      violation: (message) => {
        violations.push(message);
      },
    });
    // Without the guard the reading stops and nothing ends the process.
    const exit = await settledWithin(harness.exited, {
      description: "the harness to end after a message it could not handle",
      timeoutMs: 10_000,
    });
    expect(exit).toEqual({ exitCode: null, signal: "SIGTERM" });
    expect(violations).toEqual([
      "Stella could not handle a message from the harness.",
    ]);
  });

  test.each(["answer", "idle", "limit"])(
    "progress extends a request only until its %s",
    async (end) => {
      const harness = startShell("exec sleep 30");
      const progress: HarnessRequestProgress = { refresh: null };
      jest.useFakeTimers();
      try {
        const answer = harness.request(
          1,
          "session/load",
          { id: 1 },
          {
            idleMs: 100,
            maxMs: 250,
            progress,
          },
        );
        jest.advanceTimersByTime(80);
        progress.refresh?.();
        jest.advanceTimersByTime(99);
        expect(harness.missedDeadline()).toBe(false);
        if (end === "answer") {
          expect(harness.settle(1, Result.ok(null))).toBe(true);
          expect(Result.isOk(await answer)).toBe(true);
          jest.advanceTimersByTime(250);
          expect(harness.missedDeadline()).toBe(false);
        } else {
          if (end === "limit") {
            progress.refresh?.();
            jest.advanceTimersByTime(70);
            expect(harness.missedDeadline()).toBe(false);
          }
          jest.advanceTimersByTime(1);
          expect(harness.missedDeadline()).toBe(true);
          expect(Result.isError(await answer)).toBe(true);
        }
        expect(progress.refresh).toBeNull();
      } finally {
        restoreRealTimers();
        await harness.kill();
      }
    },
  );

  test("a request past its deadline says so, and the process ends", async () => {
    const harness = startShell("exec sleep 30");
    expect(harness.missedDeadline()).toBe(false);
    const answer = await harness.request(1, "initialize", { id: 1 }, 50);
    expect(Result.isError(answer)).toBe(true);
    expect(harness.missedDeadline()).toBe(true);
    expect(await harness.exited).toEqual({ exitCode: null, signal: "SIGTERM" });
  });

  test.each([
    { label: "stdout and stderr", stdout: "inherit" },
    { label: "stderr only", stdout: "ignore" },
  ])(
    "exit settles once after the EOF grace when a detached child holds $label open",
    async ({ stdout }) => {
      const messages: unknown[] = [];
      const violations: string[] = [];
      let exits = 0;
      const detached: { pid: number | null } = { pid: null };
      // Start a detached process in its own session that inherits the selected
      // pipes, so `tree.end()` cannot reach it and EOF never arrives on exit.
      const holder = JSON.stringify(
        `const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(10_000)"], { detached: true, stdout: ${JSON.stringify(stdout)}, stderr: "inherit" }); console.log(JSON.stringify({ kind: "detached", pid: child.pid })); console.error("before-exit"); child.unref();`,
      );
      const harness = startShell(
        `exec ${JSON.stringify(process.execPath)} -e ${holder}`,
        {
          channel: "claude-code",
          captureStderr: true,
          eofGraceMs: 100,
          message: (value) => {
            messages.push(value);
            if (
              typeof value === "object" &&
              value !== null &&
              "pid" in value &&
              typeof value.pid === "number"
            ) {
              detached.pid = value.pid;
            }
          },
          violation: (message) => {
            violations.push(message);
          },
          exit: () => {
            exits += 1;
          },
        },
      );
      const pending = harness.request(1, "turn/start", { id: 1 });
      try {
        const exit = await settledWithin(harness.exited, {
          description:
            "exited to settle after EOF grace despite inherited pipes",
          timeoutMs: 3000,
        });
        expect(exit).toEqual({ exitCode: 0, signal: null });
        expect(exits).toBe(1);
        expect(Result.isError(await pending)).toBe(true);
        expect(messages).toEqual([{ kind: "detached", pid: detached.pid }]);
        expect(harness.stderrSince(0)).toContain("before-exit");
        expect(violations).toEqual([]);
      } finally {
        const { pid } = detached;
        if (pid !== null) {
          Result.try(() => {
            process.kill(pid, "SIGKILL");
          });
        }
      }
    },
  );
});

describe("a harness's stderr tail as text", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  test("UTF-8 reads as itself", () => {
    expect(decodeStderrTail(bytes("chyba: přihlášení vypršelo"))).toBe(
      "chyba: přihlášení vypršelo",
    );
  });

  test("a tail cut inside a character drops the character's remainder", () => {
    const whole = bytes("č quota exceeded");
    expect(decodeStderrTail(whole.subarray(1))).toBe(" quota exceeded");
  });

  test("bytes that are not UTF-8 read as question marks", () => {
    expect(decodeStderrTail(new Uint8Array([0x6f, 0x6b, 0xff, 0x21]))).toBe(
      "ok?!",
    );
  });
  test("only what was written from a mark on is read", () => {
    const tail = bytes("before|during");
    expect(stderrTailSince(tail, tail.length, "before|".length)).toBe("during");
  });

  test("a full tail still shows what was written after the mark", () => {
    // The tail kept the newest 13 bytes of 30 read; the mark was at 24.
    const tail = bytes("old_____newest");
    expect(stderrTailSince(tail.subarray(1), 30, 24)).toBe("newest");
  });

  test("a mark older than the tail reads the whole tail", () => {
    const tail = bytes("kept");
    expect(stderrTailSince(tail, 100, 10)).toBe("kept");
  });

  test("appending chunks keeps only the newest bytes within the limit", () => {
    let tail: Uint8Array = new Uint8Array(0);
    tail = appendStderrTail(tail, bytes("abc"), 6);
    expect(decodeStderrTail(tail)).toBe("abc");
    tail = appendStderrTail(tail, new Uint8Array(0), 6);
    expect(decodeStderrTail(tail)).toBe("abc");
    tail = appendStderrTail(tail, bytes("defg"), 6);
    expect(decodeStderrTail(tail)).toBe("bcdefg");
    tail = appendStderrTail(tail, bytes("0123456789"), 6);
    expect(decodeStderrTail(tail)).toBe("456789");
  });
});
