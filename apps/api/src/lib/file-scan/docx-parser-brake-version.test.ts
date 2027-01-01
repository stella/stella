import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/bun";

import { classifyReplayFailure } from "@/api/handlers/case-law/ingestion/replay-failure";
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
  sha256: "87a12f3aaa41e32bc35aff89b5fed0cf234012de5fdbbd8f22e8ab9785ae5c58",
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

    const busyClassified = classifyReplayFailure(
      new WorkRefusal({
        message: "busy",
        reason: "busy",
        retryAfterMs: 1000,
        pool: "docx-light",
      }),
    );
    expect(busyClassified.code).toBe("writer-retryable");
    expect(busyClassified.scope).toBe("systemic");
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
