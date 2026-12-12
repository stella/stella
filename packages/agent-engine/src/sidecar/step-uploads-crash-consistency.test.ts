import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  appendFile,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { readKeptStepOutput, stepOutputRunDir } from "./step-outputs";
import { createStepUploads } from "./step-uploads";
import {
  CRASH_TEST_RUN_ID,
  type CrashMode,
} from "./step-uploads-crash-worker.test-helper";

const WORKER_WATCHDOG_MS = 10_000;

const spawnCrashWorker = async ({
  root,
  mode,
  receiptPath,
}: {
  root: string;
  mode: CrashMode;
  receiptPath?: string;
}) => {
  const proc = Bun.spawn(
    [
      process.execPath,
      path.join(import.meta.dir, "step-uploads-crash-worker.test-helper.ts"),
      root,
      mode,
      ...(receiptPath === undefined ? [] : [receiptPath]),
    ],
    {
      stdout: "ignore",
      stderr: "pipe",
      timeout: WORKER_WATCHDOG_MS,
      killSignal: "SIGKILL",
    },
  );
  try {
    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, signalCode: proc.signalCode, stderr };
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  }
};

describe("sidecar step-uploads real-process crash consistency (SIGKILL)", () => {
  test("SIGKILL mid-upload leaves marker on disk so restarted uploader delivers the step", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stella-sidecar-crash-"));
    try {
      const crash = await spawnCrashWorker({ root, mode: "midUpload" });
      expect(crash.stderr).toBe("");
      expect(crash.signalCode).toBe("SIGKILL");

      const runDir = stepOutputRunDir(root, CRASH_TEST_RUN_ID);
      const pendingDir = `${runDir}.pending`;
      const awaitedDir = `${runDir}.awaited`;
      expect(existsSync(pendingDir)).toBe(true);
      const pendingBefore = await readdir(pendingDir);
      expect(pendingBefore).toHaveLength(1);

      const delivered: string[] = [];
      const restarted = createStepUploads({
        pendingDir,
        awaitedDir,
        keptFile: (stepKey) => path.join(runDir, stepKey),
        log: () => undefined,
        upload: async (step) => {
          delivered.push(step.stepKey);
          return await Promise.resolve("done");
        },
      });
      await restarted.drain({ waitMs: 1000, retryEveryMs: 50 });
      const left = await restarted.leave(10);
      expect(Result.isOk(left)).toBe(true);
      if (Result.isOk(left)) {
        expect(left.value).toEqual({ stepKeys: [], more: 0 });
      }
      expect(delivered).toEqual(pendingBefore);
      expect(existsSync(pendingDir)).toBe(false);
      expect(existsSync(awaitedDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("SIGKILL after receipt before marker unlink replays idempotently on restart", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stella-sidecar-crash-"));
    const receiptPath = path.join(root, "receipts.jsonl");
    try {
      const crash = await spawnCrashWorker({
        root,
        mode: "afterUploadBeforeUnlink",
        receiptPath,
      });
      expect(crash.stderr).toBe("");
      expect(crash.signalCode).toBe("SIGKILL");
      // Receiver persisted the first attempt before the sidecar crashed.
      const beforeLines = (await readFile(receiptPath, "utf-8"))
        .trim()
        .split("\n");
      expect(beforeLines).toHaveLength(1);

      const runDir = stepOutputRunDir(root, CRASH_TEST_RUN_ID);
      const pendingDir = `${runDir}.pending`;
      const awaitedDir = `${runDir}.awaited`;

      const restarted = createStepUploads({
        pendingDir,
        awaitedDir,
        keptFile: (stepKey) => path.join(runDir, stepKey),
        log: () => undefined,
        upload: async (step) => {
          const payload = new TextDecoder().decode(
            step.content ?? new Uint8Array(),
          );
          await appendFile(
            receiptPath,
            `${JSON.stringify({ stepKey: step.stepKey, payload })}\n`,
          );
          return "done";
        },
      });
      await restarted.drain({ waitMs: 1000, retryEveryMs: 50 });
      const left = await restarted.leave(10);
      expect(Result.isOk(left)).toBe(true);
      if (Result.isOk(left)) {
        expect(left.value).toEqual({ stepKeys: [], more: 0 });
      }
      // At-least-once delivery: receiver saw both identical payloads for the single key, and marker is now gone.
      const afterLines = (await readFile(receiptPath, "utf-8"))
        .trim()
        .split("\n");
      expect(afterLines).toHaveLength(2);
      expect(afterLines.at(0)).toBe(afterLines.at(1));
      expect(afterLines.at(0)).toContain("output-for-call-1");
      expect(existsSync(pendingDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("SIGKILL after leave(2) preserves awaitedDir with 2 readable kept outputs and no pendingDir", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stella-sidecar-crash-"));
    try {
      const crash = await spawnCrashWorker({ root, mode: "afterLeave" });
      expect(crash.stderr).toBe("");
      expect(crash.signalCode).toBe("SIGKILL");

      const runDir = stepOutputRunDir(root, CRASH_TEST_RUN_ID);
      const pendingDir = `${runDir}.pending`;
      const awaitedDir = `${runDir}.awaited`;
      expect(existsSync(pendingDir)).toBe(false);
      expect(existsSync(awaitedDir)).toBe(true);

      const handedOver = await readdir(awaitedDir);
      expect(handedOver).toHaveLength(2);
      for (const stepKey of handedOver) {
        expect(
          (await readFile(path.join(awaitedDir, stepKey), "utf-8")).trim(),
        ).toBe("command");
        const kept = await readKeptStepOutput(path.join(runDir, stepKey));
        expect(kept.type).toBe("kept");
        if (kept.type === "kept") {
          expect(new TextDecoder().decode(kept.bytes)).toMatch(
            /^output-for-call-[1-3]$/u,
          );
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("stray partial .tmp marker left by a crash is ignored during drain and cleaned up on leave", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stella-sidecar-crash-"));
    try {
      const crash = await spawnCrashWorker({ root, mode: "midUpload" });
      expect(crash.stderr).toBe("");
      expect(crash.signalCode).toBe("SIGKILL");

      const runDir = stepOutputRunDir(root, CRASH_TEST_RUN_ID);
      const pendingDir = `${runDir}.pending`;
      const awaitedDir = `${runDir}.awaited`;
      // Plant a stray partial temp file alongside the real marker.
      await writeFile(path.join(pendingDir, ".partial-crash.1.tmp"), "com");

      const delivered: string[] = [];
      const restarted = createStepUploads({
        pendingDir,
        awaitedDir,
        keptFile: (stepKey) => path.join(runDir, stepKey),
        log: () => undefined,
        upload: async (step) => {
          delivered.push(step.stepKey);
          return await Promise.resolve("done");
        },
      });
      await restarted.drain({ waitMs: 1000, retryEveryMs: 50 });
      const left = await restarted.leave(10);
      expect(Result.isOk(left)).toBe(true);
      if (Result.isOk(left)) {
        expect(left.value).toEqual({ stepKeys: [], more: 0 });
      }
      expect(delivered).toHaveLength(1);
      expect(existsSync(pendingDir)).toBe(false);
      expect(existsSync(awaitedDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
