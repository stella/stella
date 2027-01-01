import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/bun";

import { classifyCourtDocxBrakeError } from "@/api/handlers/case-law/ingestion/pipeline/docx-parser-brake-scope";
import {
  classifyReplayFailure,
  replayAdapterError,
  ReplayWriteError,
} from "@/api/handlers/case-law/ingestion/replay-failure";
import { SubprocessError } from "@/api/lib/errors/tagged-errors";
import { DocumentParserLimitError } from "@/api/lib/file-scan/docx-parser-errors";
import {
  buildDocxParserBrakeVersion,
  createDocxLightWorkerHost,
  DOCX_PARSER_BRAKE_VERSION,
  DOCX_PARSER_VERSION,
  DOCX_PARSER_WORKER_REVISION,
} from "@/api/lib/file-scan/docx-parser-host";
import { LIMITS } from "@/api/lib/limits";
import { WorkRefusal } from "@/api/lib/load/work-refusal";

const FILE_SCAN_DIR = import.meta.dir;

const hashFiles = (files: readonly string[]): string => {
  const parts = files.map(
    (file) =>
      `${file}\0${readFileSync(path.join(FILE_SCAN_DIR, file), "utf-8")}`,
  );
  return sha256Hex(new TextEncoder().encode(parts.join("\0")));
};

// Pin the hash of the DOCX worker boundary files to DOCX_PARSER_WORKER_REVISION.
// Changing docx-parser-host.ts or docx-parser-worker.ts without raising
// DOCX_PARSER_WORKER_REVISION fails this test so court rows parked by the brake
// are never stranded on an unchanged version string.
const EXPECTED_WORKER_CODE_FINGERPRINT = {
  revision: 1,
  sha256: "f67a2f00779adbbdb38f5fe056d09ab47117af8c394fe6320f10d212699a23b1",
} as const;

describe("DOCX parser brake version, replay classification, and court metric isolation", () => {
  test("DOCX_PARSER_BRAKE_VERSION encodes folio-core version, worker revision, and limits", () => {
    expect(DOCX_PARSER_BRAKE_VERSION).toStartWith(
      `${DOCX_PARSER_VERSION}+w${String(DOCX_PARSER_WORKER_REVISION)}+`,
    );
    const raisedMemory = buildDocxParserBrakeVersion({
      maxRssBytes: LIMITS.docxLightWorkerRssMaxBytes + 256 * 1024 * 1024,
    });
    expect(raisedMemory).not.toBe(DOCX_PARSER_BRAKE_VERSION);

    const raisedTimeout = buildDocxParserBrakeVersion({
      timeoutMs: LIMITS.docxLightTimeoutMs + 15_000, // timeout: version-string input, never awaited
    });
    expect(raisedTimeout).not.toBe(DOCX_PARSER_BRAKE_VERSION);

    const bumpedWorker = buildDocxParserBrakeVersion({
      workerRevision: DOCX_PARSER_WORKER_REVISION + 1,
    });
    expect(bumpedWorker).not.toBe(DOCX_PARSER_BRAKE_VERSION);
  });

  test("worker code revision matches pinned fingerprint", () => {
    expect(DOCX_PARSER_WORKER_REVISION).toBe(
      EXPECTED_WORKER_CODE_FINGERPRINT.revision,
    );
    expect(hashFiles(["docx-parser-host.ts", "docx-parser-worker.ts"])).toBe(
      EXPECTED_WORKER_CODE_FINGERPRINT.sha256,
    );
  });

  test("classifyReplayFailure maps DOCX brake limits/crashes to row-scoped adapter-exception and keeps busy separate", () => {
    const rowCases: readonly unknown[] = [
      new DocumentParserLimitError({
        op: "parseDocx",
        reason: "memory",
        message: "memory limit",
      }),
      new DocumentParserLimitError({
        op: "parseDocx",
        reason: "timeout",
        message: "timeout limit",
      }),
      new DocumentParserLimitError({
        op: "parseDocx",
        reason: "size",
        message: "size limit",
      }),
      new SubprocessError({
        message: "worker crashed",
        exitCode: 137,
        termination: null,
        workerStarted: true,
      }),
    ];
    for (const error of rowCases) {
      const classified = classifyReplayFailure(error);
      expect(classified.code).toBe("adapter-exception");
      expect(classified.scope).toBe("row");
    }

    const busy = new WorkRefusal({
      message: "busy",
      reason: "busy",
      retryAfterMs: 1000,
      pool: "docx-light",
    });
    const busyClassified = classifyReplayFailure(busy);
    expect(busyClassified.code).toBe("writer-retryable");
    expect(busyClassified.scope).toBe("systemic");

    // Through the real replay stage wrapper (and write wrapper), a busy worker
    // must still classify as systemic writer-retryable, never row adapter-exception.
    const wrappedBusy = replayAdapterError({
      stage: "reparse",
      message: "Stored replay adapter threw while re-parsing a decision",
      cause: busy,
    });
    expect(classifyReplayFailure(wrappedBusy).code).toBe("writer-retryable");
    expect(classifyReplayFailure(wrappedBusy).scope).toBe("systemic");

    const writeWrappedBusy = new ReplayWriteError({
      message: "write",
      cause: wrappedBusy,
    });
    expect(classifyReplayFailure(writeWrappedBusy).code).toBe(
      "writer-retryable",
    );
    expect(classifyReplayFailure(writeWrappedBusy).scope).toBe("systemic");

    // A document limit wrapped in replayAdapterError remains row-scoped adapter-exception.
    const wrappedLimit = replayAdapterError({
      stage: "reparse",
      message: "Stored replay adapter threw while re-parsing a decision",
      cause: new DocumentParserLimitError({
        op: "parseDocx",
        reason: "memory",
        message: "memory limit",
      }),
    });
    expect(classifyReplayFailure(wrappedLimit).code).toBe("adapter-exception");
    expect(classifyReplayFailure(wrappedLimit).scope).toBe("row");
  });

  test("missing worker script sets workerStarted false, rolls back court brake, and stops replay as infrastructure", async () => {
    const host = createDocxLightWorkerHost({
      workerPath: path.join(FILE_SCAN_DIR, "nonexistent-docx-worker-file.js"),
    });
    try {
      const result = await host.execute({
        op: "parseDocx",
        bytes: new Uint8Array([1, 2, 3]).buffer,
        priority: "background",
        caller: "court",
      });
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(SubprocessError.is(result.error)).toBe(true);
        if (SubprocessError.is(result.error)) {
          expect(result.error.workerStarted).toBe(false);
        }
        // Court brake rolls back instead of holding the document.
        expect(classifyCourtDocxBrakeError(result.error)).toEqual({
          kind: "rollback",
        });
        // Replay stops as systemic infrastructure (even through replayAdapterError).
        const bareReplay = classifyReplayFailure(result.error);
        expect(bareReplay.code).toBe("unexpected");
        expect(bareReplay.scope).toBe("systemic");

        const wrappedReplay = classifyReplayFailure(
          replayAdapterError({
            stage: "reparse",
            message: "Stored replay adapter threw while re-parsing a decision",
            cause: result.error,
          }),
        );
        expect(wrappedReplay.code).toBe("unexpected");
        expect(wrappedReplay.scope).toBe("systemic");
      }
    } finally {
      host.shutdown();
    }
  });

  test("caller: court does not increment product outcome counters", async () => {
    const host = createDocxLightWorkerHost({
      workerPath: path.join(FILE_SCAN_DIR, "docx-parser-worker.ts"),
    });
    try {
      const aborted = new AbortController();
      aborted.abort();
      const courtResult = await host.execute({
        op: "parseDocx",
        bytes: new ArrayBuffer(0),
        priority: "background",
        caller: "court",
        signal: aborted.signal,
      });
      expect(Result.isError(courtResult)).toBe(true);
      expect(host.stats().outcomes).toEqual({});
    } finally {
      host.shutdown();
    }
  });
});
