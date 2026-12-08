import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { RecordingPiece } from "@stll/recording-wasm";
import { createTestState } from "@stll/test-state";

import { errorFields } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";

import {
  openRecordingReader,
  type RecordingReaderFailure,
  RecordingReaderWorkerError,
} from "./recording-reader";
import { toneWav } from "./tone-wav.test-helper";

const state = createTestState({ file: import.meta.path, config: {} });

const readAll = async (
  bytes: Uint8Array,
  extension: string | null,
): Promise<
  Result<
    { durationMs: number | null; pieces: RecordingPiece[] },
    RecordingReaderFailure
  >
> => {
  const opened = await openRecordingReader({
    bytes: bytes.slice().buffer,
    extension,
  });
  if (Result.isError(opened)) {
    return Result.err(opened.error);
  }
  const pieces: RecordingPiece[] = [];
  try {
    for (;;) {
      const read = await opened.value.next();
      if (Result.isError(read)) {
        return Result.err(read.error);
      }
      if (read.value === null) {
        return Result.ok({ durationMs: opened.value.durationMs, pieces });
      }
      pieces.push(read.value);
    }
  } finally {
    await opened.value.close();
  }
};

describe("recording reader", () => {
  test("hands out a recording's pieces in order, off the main thread", async () => {
    const read = await readAll(toneWav(60), "wav");
    if (Result.isError(read)) {
      throw new TypeError(
        `refused: ${typeof read.error === "string" ? read.error : read.error.message}`,
      );
    }
    expect(read.value.durationMs).toBe(60_000);
    expect(read.value.pieces.length).toBeGreaterThan(1);
    expect(read.value.pieces.map(({ index }) => index)).toEqual(
      read.value.pieces.map((_, index) => index),
    );
    expect(read.value.pieces.at(-1)?.endMs).toBe(60_000);
    expect(read.value.pieces.every(({ speech }) => speech)).toBe(true);
    expect(
      read.value.pieces.every(
        ({ wav }) => new TextDecoder().decode(wav.subarray(0, 4)) === "RIFF",
      ),
    ).toBe(true);
  });

  test("refuses bytes that are not a recording", async () => {
    const read = await readAll(new TextEncoder().encode("not audio"), "mp3");
    expect(Result.isError(read)).toBe(true);
  });
});

describe("a reader whose worker cannot start", () => {
  test("fails as this service's fault and names how the worker ended, never as an unreadable recording", async () => {
    const workersDir = await mkdtemp(path.join(tmpdir(), "recording-reader-"));
    try {
      state.setEnv("STELLA_WORKER_DIR", workersDir);
      const opened = await openRecordingReader({
        bytes: toneWav(5).slice().buffer,
        extension: "wav",
      });

      expect(Result.isError(opened)).toBe(true);
      if (Result.isOk(opened)) {
        return;
      }
      expect(opened.error).toBeInstanceOf(RecordingReaderWorkerError);
      expect(errorFields(readEvidence(opened.error))).toMatchObject({
        "error.type": "RecordingReaderWorkerError",
        "error.code": "worker_error",
      });
    } finally {
      await rm(workersDir, { recursive: true, force: true });
    }
  });
});
