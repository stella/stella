import { Result } from "better-result";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { canEditDocxShapes } from "@stll/docx-authoring/grouped-shapes";
import { MalformedXmlReferenceError, XmlReadError } from "@stll/docx-core/xml";
import { XmlResourceLimitError } from "@stll/docx-core/xml/limits";
import { ZipArchive, ZipError } from "@stll/docx-core/zip";
import { DocxArchiveError } from "@stll/docx-utils";
import {
  docxToMarkdown,
  extractDocumentStyleSetFromDocx,
  extractDocxText,
  FolioDocxPackageInspectionError,
  InvalidBilingualDocumentOptionsError,
  InvalidFolioOptionsError,
  parseDocx,
  readBilingualDocx,
} from "@stll/folio-core/server";
import { settledWithin, waitFor } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { classifyCourtDocxBrakeError } from "@/api/handlers/case-law/ingestion/pipeline/docx-parser-brake-scope";
import {
  classifyReplayFailure,
  replayAdapterError,
} from "@/api/handlers/case-law/ingestion/replay-failure";
import { ChatError } from "@/api/handlers/chat/errors";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import {
  ACCOUNT_ACCESS,
  createSafePublicHandler,
} from "@/api/lib/api-handlers";
import { defineEndpoint } from "@/api/lib/endpoints";
import {
  docxParserRefusalHandlerError,
  resolveHandlerError,
} from "@/api/lib/errors/handler-error-resolution";
import { httpFailureAnswer } from "@/api/lib/errors/http-failure-answer";
import { HandlerError, SubprocessError } from "@/api/lib/errors/tagged-errors";
import { createBinaryFrameReader } from "@/api/lib/file-scan/binary-frame-reader";
import { parseScannedDocxReadOnly } from "@/api/lib/file-scan/document-parsers";
import {
  DOCUMENT_PARSER_LIMIT_CODE,
  DOCUMENT_PARSER_LIMIT_MESSAGE,
  DocumentParserLimitError,
  isTransientDocxParserError,
} from "@/api/lib/file-scan/docx-parser-errors";
import {
  createDocxLightWorkerHost as createRawDocxLightWorkerHost,
  DOCX_PARSER_VERSION,
  type DocxLightOp,
  type DocxLightPriority,
  type DocxTypedRefusalError,
  reconstructRefusal,
} from "@/api/lib/file-scan/docx-parser-host";
import {
  type SerializedDocxRefusal,
  serializeRefusal,
} from "@/api/lib/file-scan/docx-parser-worker";
import { scanUpload } from "@/api/lib/file-scan/scan-upload";
import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";
import { LIMITS } from "@/api/lib/limits";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  acquireChildWorkerRss,
  readChildWorkerBudgetMetrics,
  resetWorkAdmissionForTesting,
  WorkRefusal,
} from "@/api/lib/load/work-admission";
import { logger } from "@/api/lib/observability/logger";
import * as observeFailureModule from "@/api/lib/observability/observe-failure";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { internalFailureResult } from "@/api/mcp/tool-utils";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

import rootManifest from "../../../../../package.json" with { type: "json" };

const testState = createTestState({ file: import.meta.path, config: {} });

const createDocxLightWorkerHost = (
  options?: Parameters<typeof createRawDocxLightWorkerHost>[0],
) => {
  const host = createRawDocxLightWorkerHost(options);
  return {
    ...host,
    execute: async <TOp extends DocxLightOp>(args: {
      readonly op: TOp;
      readonly bytes: ArrayBuffer;
      readonly options?: unknown;
      readonly signal?: AbortSignal | undefined;
      readonly priority?: DocxLightPriority | undefined;
      readonly callTimeoutMs?: number | undefined;
      readonly deadlineAtMs?: number | undefined;
    }) => {
      const result = await host.execute(args);
      if (Result.isError(result)) {
        throw result.error;
      }
      return result.value;
    },
    verifySafeToOpen: async (bytes: ArrayBuffer, signal?: AbortSignal) => {
      const result = await host.verifySafeToOpen(bytes, signal);
      if (Result.isError(result)) {
        throw result.error;
      }
    },
  };
};

const tempDirs: string[] = [];

const makeTempWorker = (source: string): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "docx-parser-host-test-"));
  tempDirs.push(dir);
  const file = path.join(dir, "worker.ts");
  writeFileSync(file, source);
  return file;
};

afterEach(() => {
  resetWorkAdmissionForTesting();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const SYNTHETIC_BINARY_STANDIN_WORKER = `
import { deserialize, serialize } from "node:v8";

const writeFrame = (obj: unknown) => {
  const payload = serialize(obj);
  const frame = new Uint8Array(4 + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, 4);
  process.stdout.write(frame);
};

writeFrame({ ready: true });

let buffered = new Uint8Array(0);
for await (const chunk of Bun.stdin.stream()) {
  const merged = new Uint8Array(buffered.byteLength + chunk.byteLength);
  merged.set(buffered);
  merged.set(chunk, buffered.byteLength);
  buffered = merged;
  while (buffered.byteLength >= 4) {
    const len = new DataView(buffered.buffer, buffered.byteOffset, buffered.byteLength).getUint32(0, false);
    if (buffered.byteLength < 4 + len) break;
    const req = deserialize(buffered.subarray(4, 4 + len)) as { id: number; docxBytes: Uint8Array };
    buffered = buffered.subarray(4 + len);
    const marker = Buffer.from(req.docxBytes).toString("utf8");
    if (marker === "HANG") {
      while (true) {}
    }
    if (marker === "OOM") {
      const sink: Uint8Array[] = [];
      while (true) {
        const block = new Uint8Array(8 * 1024 * 1024);
        block.fill(1);
        sink.push(block);
      }
    }
    if (marker === "OVERSIZE") {
      writeFrame({ id: req.id, ok: true, result: new Uint8Array(2 * 1024 * 1024), rssBytes: process.memoryUsage.rss() });
      continue;
    }
    if (marker === "CRASH") {
      process.exit(17);
    }
    if (marker === "UNKNOWN_REFUSAL") {
      writeFrame({
        id: req.id,
        ok: false,
        refusal: { kind: "unknown" },
        rssBytes: process.memoryUsage.rss(),
      });
      continue;
    }
    if (marker === "SLOW_20MS") {
      await Bun.sleep(20);
    }
    if (marker === "SLOW_80MS") {
      await Bun.sleep(80);
    }
    if (marker === "SLOW_220MS") {
      await Bun.sleep(220);
    }
    if (marker === "HIGH_RSS_DELAYED_EXIT") {
      writeFrame({
        id: req.id,
        ok: true,
        result: { echoed: marker, pid: process.pid },
        rssBytes: 300 * 1024 * 1024,
      });
      await Bun.sleep(150);
      continue;
    }
    writeFrame({
      id: req.id,
      ok: true,
      result: { echoed: marker, pid: process.pid },
      rssBytes: process.memoryUsage.rss(),
    });
  }
}
`;

const toAb = (text: string): ArrayBuffer => {
  const bytes = new TextEncoder().encode(text);
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
};

const echoResponseSchema = v.object({
  echoed: v.string(),
  pid: v.number(),
});

describe("docx-parser-host (binary light lane)", () => {
  test("DOCX_PARSER_VERSION is derived from workspace @stll/folio-core catalog version", () => {
    expect(DOCX_PARSER_VERSION).toBe(
      `folio-core@${rootManifest.catalog["@stll/folio-core"]}`,
    );
  });

  test("timeout kills only the offending call; a waiter behind it runs on a fresh replacement worker and succeeds", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 300, // timeout under test
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      const first = v.parse(
        echoResponseSchema,
        await host.execute({ op: "parseDocx", bytes: toAb("OK-1") }),
      );
      expect(first.echoed).toBe("OK-1");

      const [hung, waiter] = await Promise.allSettled([
        host.execute({ op: "parseDocx", bytes: toAb("HANG") }),
        host.execute({ op: "parseDocx", bytes: toAb("OK-2") }),
      ]);

      expect(hung.status).toBe("rejected");
      if (hung.status === "rejected") {
        expect(DocumentParserLimitError.is(hung.reason)).toBe(true);
        if (DocumentParserLimitError.is(hung.reason)) {
          expect(hung.reason.reason).toBe("timeout");
          const answer = httpFailureAnswer(hung.reason);
          expect(answer.status).toBe(422);
          expect(answer.code).toBe(DOCUMENT_PARSER_LIMIT_CODE);
        }
      }

      expect(waiter.status).toBe("fulfilled");
      if (waiter.status === "fulfilled") {
        const val = v.parse(echoResponseSchema, waiter.value);
        expect(val.echoed).toBe("OK-2");
        expect(val.pid).not.toBe(first.pid);
      }

      const counts = host.stats().outcomes["parseDocx"];
      expect(counts?.ok).toBe(2);
      expect(counts?.timeout).toBe(1);
    } finally {
      host.shutdown();
    }
  });

  test("memory limit breach returns DocumentParserLimitError(memory) (422) and recovers cleanly", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 10_000,
      maxRssBytes: 96 * 1024 * 1024,
    });
    try {
      const before = v.parse(
        echoResponseSchema,
        await host.execute({ op: "parseDocx", bytes: toAb("BEFORE-OOM") }),
      );
      let caught: unknown;
      try {
        await host.execute({ op: "parseDocx", bytes: toAb("OOM") });
      } catch (error) {
        caught = error;
      }
      expect(DocumentParserLimitError.is(caught)).toBe(true);
      if (DocumentParserLimitError.is(caught)) {
        expect(caught.reason).toBe("memory");
        expect(httpFailureAnswer(caught).status).toBe(422);
      }

      const recovered = v.parse(
        echoResponseSchema,
        await host.execute({ op: "parseDocx", bytes: toAb("AFTER-OOM") }),
      );
      expect(recovered.echoed).toBe("AFTER-OOM");
      expect(recovered.pid).not.toBe(before.pid);
    } finally {
      host.shutdown();
    }
  });

  test("oversized binary frame returns DocumentParserLimitError(size) (422), not a crash", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 5000,
      maxRssBytes: 256 * 1024 * 1024,
      maxFrameBytes: 256 * 1024,
    });
    try {
      let caught: unknown;
      try {
        await host.execute({ op: "parseDocx", bytes: toAb("OVERSIZE") });
      } catch (error) {
        caught = error;
      }
      expect(DocumentParserLimitError.is(caught)).toBe(true);
      if (DocumentParserLimitError.is(caught)) {
        expect(caught.reason).toBe("size");
        expect(httpFailureAnswer(caught).status).toBe(422);
      }
      expect(host.stats().outcomes["parseDocx"]?.size).toBe(1);
      expect(host.stats().outcomes["parseDocx"]?.crashed).toBe(0);
    } finally {
      host.shutdown();
    }
  });

  test("caller abort records outcome cancelled (never crashed), and worker crash stays 500", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 5000,
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      let cancelErr: unknown;
      try {
        await host.execute({
          op: "parseDocx",
          bytes: toAb("HANG"),
          signal: AbortSignal.timeout(50),
        });
      } catch (error) {
        cancelErr = error;
      }
      expect(cancelErr).toBeDefined();
      expect(host.stats().outcomes["parseDocx"]?.cancelled).toBe(1);
      expect(host.stats().outcomes["parseDocx"]?.crashed).toBe(0);

      let crashErr: unknown;
      try {
        await host.execute({ op: "parseDocx", bytes: toAb("CRASH") });
      } catch (error) {
        crashErr = error;
      }
      expect(DocumentParserLimitError.is(crashErr)).toBe(false);
      expect(SubprocessError.is(crashErr)).toBe(true);
      expect(httpFailureAnswer(crashErr).status).toBe(500);
      expect(host.stats().outcomes["parseDocx"]?.crashed).toBe(1);
    } finally {
      host.shutdown();
    }
  });

  test("WorkRefusal maps to HTTP 503 with Retry-After", () => {
    const refusal = new WorkRefusal({
      message: "Work capacity is unavailable",
      reason: "busy",
      retryAfterMs: 2500,
      pool: "docx-light",
    });
    const answer = httpFailureAnswer(refusal);
    expect(answer.status).toBe(503);
    expect(answer.retryable).toBe(true);
    expect(answer.retryAfterSeconds).toBe(3);
  });

  test("recycled worker with delayed exit never kills the next call on a replacement worker", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 5000,
      maxRssBytes: 512 * 1024 * 1024,
      softRecycleRssBytes: 256 * 1024 * 1024,
    });
    try {
      const first = v.parse(
        echoResponseSchema,
        await host.execute({
          op: "parseDocx",
          bytes: toAb("HIGH_RSS_DELAYED_EXIT"),
        }),
      );
      // Immediately issue a second call (80ms) while worker #1 is exiting.
      const second = v.parse(
        echoResponseSchema,
        await host.execute({ op: "parseDocx", bytes: toAb("SLOW_80MS") }),
      );
      expect(second.echoed).toBe("SLOW_80MS");
      expect(second.pid).not.toBe(first.pid);
      expect(host.stats().outcomes["parseDocx"]?.crashed ?? 0).toBe(0);
    } finally {
      host.shutdown();
    }
  });

  test("busy light worker cannot be evicted mid-turn, and notifies waiting child RSS callers the instant it becomes idle", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const budget = LIMITS.childWorkerRssBudgetBytes;
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 5000,
      maxRssBytes: budget,
    });
    try {
      const busyCall = host.execute({
        op: "parseDocx",
        bytes: toAb("SLOW_80MS"),
      });
      await waitFor(
        () =>
          readChildWorkerBudgetMetrics().bytesInFlight === budget
            ? true
            : undefined,
        { description: "light worker holds child RSS reservation" },
      );

      const contender = await acquireChildWorkerRss({
        bytes: budget,
        maxWaitMs: 2000,
      });
      expect(contender.isOk()).toBe(true);
      expect(host.stats().workerAlive).toBe(false);
      if (contender.isOk()) {
        contender.value();
      }
      await busyCall;
      expect(readChildWorkerBudgetMetrics().bytesInFlight).toBe(0);
    } finally {
      host.shutdown();
    }
  });

  test("binary frame reader handles a 60 MiB frame in 64 KiB chunks in linear time", () => {
    const totalBytes = 60 * 1024 * 1024;
    const chunkSize = 64 * 1024;
    let receivedLength = 0;
    let firstByte = -1;
    let lastByte = -1;

    const reader = createBinaryFrameReader({
      maxFrameBytes: 64 * 1024 * 1024,
      onFrame: (frame) => {
        receivedLength = frame.byteLength;
        firstByte = frame[0] ?? -1;
        lastByte = frame[frame.byteLength - 1] ?? -1;
      },
    });

    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, totalBytes, false);
    expect(reader.push(header)).toBe("ok");

    const chunk = new Uint8Array(chunkSize);
    chunk.fill(0x5a);
    let sent = 0;
    let chunkCount = 0;
    while (sent < totalBytes) {
      const size = Math.min(chunkSize, totalBytes - sent);
      const slice = size === chunkSize ? chunk : chunk.subarray(0, size);
      expect(reader.push(slice)).toBe("ok");
      sent += size;
      chunkCount += 1;
    }

    expect(chunkCount).toBe(960);
    expect(receivedLength).toBe(totalBytes);
    expect(firstByte).toBe(0x5a);
    expect(lastByte).toBe(0x5a);
  });

  test("verifySafeToOpen retries a timeout once before short-TTL caching and re-tries after TTL expiry", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    let now = 1_000_000;
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 120, // timeout under test
      maxRssBytes: 256 * 1024 * 1024,
      openCheckTimeoutTtlMs: 60_000,
      nowMs: () => now,
    });
    try {
      let err1: unknown;
      try {
        await host.verifySafeToOpen(toAb("HANG"));
      } catch (error) {
        err1 = error;
      }
      expect(DocumentParserLimitError.is(err1)).toBe(true);
      // Must have tried twice (initial + 1 solo retry).
      expect(host.stats().outcomes["openCheck"]?.timeout).toBe(2);

      // Within TTL: served from cache without spawning another worker.
      let err2: unknown;
      try {
        await host.verifySafeToOpen(toAb("HANG"));
      } catch (error) {
        err2 = error;
      }
      expect(DocumentParserLimitError.is(err2)).toBe(true);
      expect(host.stats().outcomes["openCheck"]?.timeout).toBe(2);

      // After TTL expiry: runs again (2 more attempts).
      now += 61_000;
      let err3: unknown;
      try {
        await host.verifySafeToOpen(toAb("HANG"));
      } catch (error) {
        err3 = error;
      }
      expect(DocumentParserLimitError.is(err3)).toBe(true);
      expect(host.stats().outcomes["openCheck"]?.timeout).toBe(4);
    } finally {
      host.shutdown();
    }
  });

  test("priority queue serves interactive callers ahead of 55 background callers with 60 concurrent calls and zero failures", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 10_000,
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      const completionOrder: string[] = [];
      const tasks: Promise<unknown>[] = [];
      // First call occupies the worker for 20ms while the next 59 queue up.
      tasks.push(
        (async () => {
          await host.execute({
            op: "parseDocx",
            bytes: toAb("SLOW_20MS"),
            priority: "background",
          });
          completionOrder.push("seed");
        })(),
      );
      for (let i = 0; i < 54; i++) {
        tasks.push(
          (async () => {
            await host.execute({
              op: "parseDocx",
              bytes: toAb(`bg-${i}`),
              priority: "background",
            });
            completionOrder.push(`bg-${i}`);
          })(),
        );
      }
      for (let i = 0; i < 5; i++) {
        tasks.push(
          (async () => {
            await host.execute({
              op: "parseDocx",
              bytes: toAb(`interactive-${i}`),
              priority: "interactive",
            });
            completionOrder.push(`interactive-${i}`);
          })(),
        );
      }
      await Promise.all(tasks);
      expect(completionOrder.length).toBe(60);
      // All 5 interactive calls must jump ahead of the queued background calls.
      const lastInteractiveIndex = Math.max(
        ...completionOrder
          .map((label, idx) => (label.startsWith("interactive-") ? idx : -1))
          .filter((idx) => idx !== -1),
      );
      expect(lastInteractiveIndex).toBeLessThan(10);
    } finally {
      host.shutdown();
    }
  });

  test("preserves DocxArchiveError typed refusal (422) for corrupt archives and records outcome refused", async () => {
    const host = createDocxLightWorkerHost();
    try {
      // Truncated ZIP header triggers archive refusal in folio-core.
      const corruptZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00])
        .buffer;
      let workerErr: unknown;
      try {
        await host.execute({ op: "parseDocx", bytes: corruptZip });
      } catch (error) {
        workerErr = error;
      }
      expect(DocxArchiveError.is(workerErr)).toBe(true);
      expect(resolveHandlerError(workerErr)?.status).toBe(422);
      expect(host.stats().outcomes["parseDocx"]?.refused).toBe(1);
      expect(host.stats().outcomes["parseDocx"]?.crashed).toBe(0);
    } finally {
      host.shutdown();
    }
  });

  test("deep-equality: all 6 light operations return identical results in-process and through the binary worker", async () => {
    const host = createDocxLightWorkerHost();
    try {
      const fixturePath = path.resolve(
        import.meta.dir,
        "../../../../../apps/web/e2e/fixtures/simple.docx",
      );
      const raw = readFileSync(fixturePath);
      const ab = raw.buffer.slice(
        raw.byteOffset,
        raw.byteOffset + raw.byteLength,
      );

      // parseDocx preserves all enumerable fields, arrays, ArrayBuffers, and
      // shared references; only internal non-enumerable folio Symbol keys are
      // not carried by v8 structured clone (none of the 4 read-only callers
      // re-serialize FolioDocument).
      const [inDoc, wDoc] = await Promise.all([
        parseDocx(ab),
        host.execute({ op: "parseDocx", bytes: ab }),
      ]);
      expect(Object.keys(wDoc)).toEqual(Object.keys(inDoc));
      expect(wDoc.package.document.content).toEqual(
        inDoc.package.document.content,
      );
      expect(wDoc.package.document.sections).toEqual(
        inDoc.package.document.sections,
      );
      expect(wDoc.requiredFonts).toEqual(inDoc.requiredFonts);
      expect(wDoc.warnings).toEqual(inDoc.warnings);

      const [inMd, wMd] = await Promise.all([
        docxToMarkdown(ab),
        host.execute({ op: "docxToMarkdown", bytes: ab }),
      ]);
      expect(wMd).toEqual(inMd);

      const [inText, wText] = await Promise.all([
        extractDocxText(ab),
        host.execute({ op: "extractDocxText", bytes: ab }),
      ]);
      expect(wText).toEqual(inText);

      const [inBi, wBi] = await Promise.all([
        readBilingualDocx(ab),
        host.execute({ op: "readBilingualDocx", bytes: ab }),
      ]);
      expect(wBi).toEqual(inBi);

      const styleOpts = { name: "Fixture" };
      const [inStyle, wStyle] = await Promise.all([
        extractDocumentStyleSetFromDocx(ab, styleOpts),
        host.execute({
          op: "extractDocumentStyleSet",
          bytes: ab,
          options: styleOpts,
        }),
      ]);
      expect(wStyle).toEqual(inStyle);

      const [inCheck, wCheck] = await Promise.all([
        canEditDocxShapes(ab),
        host.execute({ op: "editCheck", bytes: ab }),
      ]);
      expect(wCheck).toEqual({ editable: inCheck });
    } finally {
      host.shutdown();
    }
  });

  test("real HTTP route returns 503 with Retry-After for WorkRefusal and 422 for DocumentParserLimitError", async () => {
    const app = createHttpApp({
      middleware: [errorBoundary],
      routes: routes({
        "/busy": {
          GET: defineEndpoint.public({ effect: "read" }, () => {
            throw new WorkRefusal({
              message: "Work capacity is unavailable",
              reason: "busy",
              retryAfterMs: 3500,
              pool: "docx-light",
            });
          }),
        },
        "/limit": {
          GET: defineEndpoint.public({ effect: "read" }, () => {
            throw new DocumentParserLimitError({
              message: DOCUMENT_PARSER_LIMIT_MESSAGE,
              reason: "timeout",
              op: "parseDocx",
            });
          }),
        },
      }),
    });
    const server = serveForTest(app);
    try {
      const busyRes = await fetch(new URL("/busy", server.url));
      expect(busyRes.status).toBe(503);
      expect(busyRes.headers.get("retry-after")).toBe("4");
      const busyBody: unknown = await busyRes.json();
      expect(busyBody).toMatchObject({
        code: "service_busy",
        retryable: true,
      });

      const limitRes = await fetch(new URL("/limit", server.url));
      expect(limitRes.status).toBe(422);
      const limitBody: unknown = await limitRes.json();
      expect(limitBody).toMatchObject({
        code: DOCUMENT_PARSER_LIMIT_CODE,
        retryable: false,
        message: DOCUMENT_PARSER_LIMIT_MESSAGE,
      });
    } finally {
      await server.stop();
    }
  });

  test("worker killed while idle is immediately replaced before sendFrame instead of waiting out the call timeout", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 10_000,
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      const first = v.parse(
        echoResponseSchema,
        await host.execute({ op: "parseDocx", bytes: toAb("WARM_IDLE") }),
      );
      expect(host.stats().workerAlive).toBe(true);

      // Simulate OS/external kill while idle.
      process.kill(first.pid, "SIGKILL");
      await waitFor(() => (!host.stats().workerAlive ? true : undefined), {
        description: "killed idle worker marked dead",
      });

      const second = v.parse(
        echoResponseSchema,
        await host.execute({
          op: "parseDocx",
          bytes: toAb("AFTER_IDLE_DEATH"),
        }),
      );
      expect(second.echoed).toBe("AFTER_IDLE_DEATH");
      expect(second.pid).not.toBe(first.pid);
      expect(host.stats().outcomes["parseDocx"]?.timeout ?? 0).toBe(0);
      expect(host.stats().outcomes["parseDocx"]?.crashed ?? 0).toBe(0);
    } finally {
      host.shutdown();
    }
  });

  test("isTransientDocxParserError separates busy/timeout (retryable) from memory/size (terminal)", () => {
    expect(
      isTransientDocxParserError(
        new WorkRefusal({
          message: "Work capacity is unavailable",
          reason: "busy",
          retryAfterMs: 1000,
        }),
      ),
    ).toBe(true);
    expect(
      isTransientDocxParserError(
        new DocumentParserLimitError({
          message: DOCUMENT_PARSER_LIMIT_MESSAGE,
          reason: "timeout",
          op: "parseDocx",
        }),
      ),
    ).toBe(true);
    expect(
      isTransientDocxParserError(
        new DocumentParserLimitError({
          message: DOCUMENT_PARSER_LIMIT_MESSAGE,
          reason: "memory",
          op: "parseDocx",
        }),
      ),
    ).toBe(false);
    expect(
      isTransientDocxParserError(
        new DocumentParserLimitError({
          message: DOCUMENT_PARSER_LIMIT_MESSAGE,
          reason: "size",
          op: "parseDocx",
        }),
      ),
    ).toBe(false);
  });

  test("call timeout shorter than worker-acquisition wait aborts acquisition and never leaks a timerless worker", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const budget = LIMITS.childWorkerRssBudgetBytes;
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 80, // timeout under test
      maxRssBytes: budget,
    });
    // Hold the entire child RSS budget so ensureWorker must wait.
    const holder = await acquireChildWorkerRss({
      bytes: budget,
      maxWaitMs: 5000,
    });
    expect(holder.isOk()).toBe(true);
    try {
      let err: unknown;
      try {
        await host.execute({ op: "parseDocx", bytes: toAb("WAIT_TIMEOUT") });
      } catch (error) {
        err = error;
      }
      expect(WorkRefusal.is(err)).toBe(true);
      if (WorkRefusal.is(err)) {
        expect(err.reason).toBe("busy");
        expect(err.pool).toBe("docx-light");
      }
      expect(host.stats().workerAlive).toBe(false);
    } finally {
      if (holder.isOk()) {
        holder.value();
      }
      host.shutdown();
    }
    // After releasing the budget, the next call acquires a fresh worker and succeeds.
    const host2 = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 5000,
      maxRssBytes: 512 * 1024 * 1024,
    });
    try {
      const ok = v.parse(
        echoResponseSchema,
        await host2.execute({ op: "parseDocx", bytes: toAb("AFTER_TIMEOUT") }),
      );
      expect(ok.echoed).toBe("AFTER_TIMEOUT");
    } finally {
      host2.shutdown();
    }
  });

  test("waiting interactive caller behind a slow first file succeeds within web client retry patience (3 retries)", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 5000,
      maxRssBytes: 256 * 1024 * 1024,
      interactiveMaxWaitMs: 90,
    });
    try {
      const slowFirst = host.execute({
        op: "parseDocx",
        bytes: toAb("SLOW_220MS"),
        priority: "interactive",
      });
      await waitFor(() => (host.stats().workerAlive ? true : undefined), {
        description: "slow first call occupies the worker",
      });

      let busyCount = 0;
      let result: { echoed: string; pid: number } | null = null;
      for (let attempt = 0; attempt <= 3; attempt += 1) {
        try {
          result = v.parse(
            echoResponseSchema,
            await host.execute({
              op: "parseDocx",
              bytes: toAb("SMALL_WAITING_CONTRACT"),
              priority: "interactive",
            }),
          );
          break;
        } catch (error) {
          expect(WorkRefusal.is(error)).toBe(true);
          busyCount += 1;
        }
      }
      await slowFirst;
      expect(busyCount).toBeGreaterThanOrEqual(1);
      expect(result?.echoed).toBe("SMALL_WAITING_CONTRACT");
    } finally {
      host.shutdown();
    }
  });

  test("kept worker isolates two different documents with zero cross-bleed, including after a mid-call abort", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 5000,
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      const docA = v.parse(
        echoResponseSchema,
        await host.execute({ op: "parseDocx", bytes: toAb("SECRET_DOC_A") }),
      );
      const docB = v.parse(
        echoResponseSchema,
        await host.execute({ op: "parseDocx", bytes: toAb("CLEAN_DOC_B") }),
      );
      expect(docB.pid).toBe(docA.pid);
      expect(docB.echoed).toBe("CLEAN_DOC_B");
      expect(docB.echoed).not.toContain("SECRET_DOC_A");

      // Abort a hung call mid-flight, then run a third document on a fresh worker.
      let aborted: unknown;
      try {
        await host.execute({
          op: "parseDocx",
          bytes: toAb("HANG"),
          signal: AbortSignal.timeout(50),
        });
      } catch (error) {
        aborted = error;
      }
      expect(aborted).toBeDefined();

      const docC = v.parse(
        echoResponseSchema,
        await host.execute({ op: "parseDocx", bytes: toAb("CLEAN_DOC_C") }),
      );
      expect(docC.pid).not.toBe(docA.pid);
      expect(docC.echoed).toBe("CLEAN_DOC_C");
      expect(docC.echoed).not.toContain("SECRET_DOC_A");
    } finally {
      host.shutdown();
    }
  });

  test("real safe handler preserves 503 service_busy and 422 limit through ChatError and 500 HandlerError wrappers", async () => {
    const busyHandler = createSafePublicHandler(
      {
        effect: "read",
        contract: "patch",
        contentDelivery: { type: "none", reason: "test" },
        description: "test busy",
        access: "read",
        cache: { kind: "none" },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "document_processing" },
      },
      async function* () {
        const cause = new ChatError({
          message: "Failed to extract text from chat DOCX attachment",
          cause: new WorkRefusal({
            message: "Work capacity is unavailable",
            reason: "busy",
            retryAfterMs: 3000,
            pool: "docx-light",
          }),
        });
        return Result.err(
          new HandlerError({
            status: 500,
            message: cause.message,
            cause,
          }),
        );
      },
    );

    const limitHandler = createSafePublicHandler(
      {
        effect: "read",
        contract: "patch",
        contentDelivery: { type: "none", reason: "test" },
        description: "test limit",
        access: "read",
        cache: { kind: "none" },
        accountAccess: ACCOUNT_ACCESS.sandbox,
        mcp: { type: "internal", reason: "document_processing" },
      },
      async function* () {
        const limitErr = new DocumentParserLimitError({
          message: DOCUMENT_PARSER_LIMIT_MESSAGE,
          op: "readBilingualDocx",
          reason: "memory",
        });
        return Result.err(
          docxParserRefusalHandlerError(limitErr) ??
            new HandlerError({ status: 422, message: "wrong" }),
        );
      },
    );

    const app = createHttpApp({
      middleware: [errorBoundary],
      routes: routes({
        "/test-docx-handlers/busy": { GET: busyHandler },
        "/test-docx-handlers/limit": { GET: limitHandler },
      }),
    });

    const server = serveForTest(app);
    try {
      const busyRes = await fetch(
        new URL("/test-docx-handlers/busy", server.url),
      );
      expect(busyRes.status).toBe(503);
      expect(Number(busyRes.headers.get("retry-after"))).toBeGreaterThanOrEqual(
        3,
      );
      const busyBody = v.parse(
        v.object({
          code: v.string(),
          message: v.string(),
          retryable: v.boolean(),
        }),
        await busyRes.json(),
      );
      expect(busyBody.code).toBe("service_busy");
      expect(busyBody.retryable).toBe(true);

      const limitRes = await fetch(
        new URL("/test-docx-handlers/limit", server.url),
      );
      expect(limitRes.status).toBe(422);
      const limitBody = v.parse(
        v.object({
          code: v.string(),
          message: v.string(),
        }),
        await limitRes.json(),
      );
      expect(limitBody.code).toBe(DOCUMENT_PARSER_LIMIT_CODE);
      expect(limitBody.message).toBe(DOCUMENT_PARSER_LIMIT_MESSAGE);
    } finally {
      await server.stop();
    }
  });

  test("MCP internalFailureResult maps WorkRefusal to retryable upstream_unavailable and limit to non-retryable validation_error", () => {
    const busyMcp = internalFailureResult(
      new WorkRefusal({
        message: "Work capacity is unavailable",
        reason: "busy",
        retryAfterMs: 2500,
        pool: "docx-light",
      }),
      "mcp.test.busy",
    );
    expect(busyMcp.status).toBe("error");
    if (busyMcp.error.type === "structured") {
      expect(busyMcp.error.code).toBe("upstream_unavailable");
      expect(busyMcp.error.retryable).toBe(true);
      expect(busyMcp.error.retryAfterMs).toBe(2500);
    } else {
      throw new Error("Expected structured MCP error for WorkRefusal");
    }

    const limitMcp = internalFailureResult(
      new DocumentParserLimitError({
        message: DOCUMENT_PARSER_LIMIT_MESSAGE,
        op: "extractDocxText",
        reason: "memory",
      }),
      "mcp.test.limit",
    );
    expect(limitMcp.status).toBe("error");
    if (limitMcp.error.type === "structured") {
      expect(limitMcp.error.code).toBe("validation_error");
      expect(limitMcp.error.message).toBe(DOCUMENT_PARSER_LIMIT_MESSAGE);
      expect(limitMcp.error.retryable).toBe(false);
    } else {
      throw new Error(
        "Expected structured MCP error for DocumentParserLimitError",
      );
    }
  });

  test("shared interactive deadline ends with busy in queue or when shortened, and limit only when full base time expires", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 120, // timeout under test
      interactiveMaxWaitMs: 2000,
      interactiveTotalDeadlineMs: 180,
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      // Warm up worker so spawn time does not distort small-number timing.
      await host.execute({
        op: "parseDocx",
        bytes: toAb("WARM"),
        priority: "background",
      });

      // (a) Deadline expires while waiting in queue -> WorkRefusal (busy)
      const blocker = host.execute({
        op: "parseDocx",
        bytes: toAb("SLOW_220MS"),
        priority: "background",
        callTimeoutMs: 500,
      });
      let queueErr: unknown;
      try {
        await host.execute({
          op: "parseDocx",
          bytes: toAb("QUEUED_INTERACTIVE"),
          priority: "interactive",
        });
      } catch (error) {
        queueErr = error;
      }
      await blocker;
      expect(WorkRefusal.is(queueErr)).toBe(true);

      // (b) Reading gets its FULL base time (120 ms <= 180 ms deadline) and times out -> DocumentParserLimitError(timeout)
      let fullReadErr: unknown;
      try {
        await host.execute({
          op: "parseDocx",
          bytes: toAb("SLOW_220MS"),
          priority: "interactive",
        });
      } catch (error) {
        fullReadErr = error;
      }
      expect(DocumentParserLimitError.is(fullReadErr)).toBe(true);
      if (DocumentParserLimitError.is(fullReadErr)) {
        expect(fullReadErr.reason).toBe("timeout");
      }

      // (c) Long queue wait (~80 ms) shortens remaining time (~100 ms < 120 ms base time) -> timeout at shortened limit gives service_busy (WorkRefusal)
      const queueWaitBlocker = host.execute({
        op: "parseDocx",
        bytes: toAb("SLOW_80MS"),
        priority: "background",
        callTimeoutMs: 500,
      });
      let shortenedErr: unknown;
      try {
        await host.execute({
          op: "parseDocx",
          bytes: toAb("SLOW_220MS"),
          priority: "interactive",
        });
      } catch (error) {
        shortenedErr = error;
      }
      await queueWaitBlocker;
      expect(WorkRefusal.is(shortenedErr)).toBe(true);
      if (WorkRefusal.is(shortenedErr)) {
        expect(shortenedErr.reason).toBe("busy");
        expect(shortenedErr.pool).toBe("docx-light");
        expect(httpFailureAnswer(shortenedErr)).toMatchObject({
          status: 503,
          code: "service_busy",
          retryable: true,
        });
      }

      // (d) Two reads in one request share a single deadlineAtMs: first takes ~80 ms, second gets shortened remaining ~100 ms and answers service_busy.
      // Warm up replacement worker after (c)'s timeout so (d) measures read time, not cold spawn.
      await host.execute({ op: "parseDocx", bytes: toAb("OK") });
      const sharedDeadlineAtMs = host.nowMonotonicMs() + 180;
      const first = await host.execute({
        op: "parseDocx",
        bytes: toAb("SLOW_80MS"),
        priority: "interactive",
        deadlineAtMs: sharedDeadlineAtMs,
      });
      expect(v.parse(echoResponseSchema, first).echoed).toBe("SLOW_80MS");

      let secondErr: unknown;
      try {
        await host.execute({
          op: "parseDocx",
          bytes: toAb("SLOW_220MS"),
          priority: "interactive",
          deadlineAtMs: sharedDeadlineAtMs,
        });
      } catch (error) {
        secondErr = error;
      }
      expect(WorkRefusal.is(secondErr)).toBe(true);
      if (WorkRefusal.is(secondErr)) {
        expect(secondErr.reason).toBe("busy");
        expect(secondErr.pool).toBe("docx-light");
      }
    } finally {
      host.shutdown();
    }
  });

  test("WorkRefusal from another pool or with reason aborted never maps to docx service_busy", () => {
    const otherPool = new WorkRefusal({
      message: "Work capacity is unavailable",
      reason: "busy",
      retryAfterMs: 2000,
      pool: "chat-script",
    });
    expect(docxParserRefusalHandlerError(otherPool)).toBeNull();
    expect(httpFailureAnswer(otherPool).status).toBe(500);

    const abortedDocx = new WorkRefusal({
      message: "Work cancelled",
      reason: "aborted",
      retryAfterMs: 0,
      pool: "docx-light",
    });
    expect(docxParserRefusalHandlerError(abortedDocx)).toBeNull();
    expect(httpFailureAnswer(abortedDocx).status).toBe(500);
  });

  test("busy shared child-worker RSS budget tags pool docx-light and answers 503 service_busy", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const held = await acquireChildWorkerRss({
      bytes: LIMITS.childWorkerRssBudgetBytes,
      maxWaitMs: 0,
    });
    expect(held.isOk()).toBe(true);
    if (held.isErr()) {
      return;
    }
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      interactiveMaxWaitMs: 50,
      interactiveTotalDeadlineMs: 2000,
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      let caught: unknown;
      try {
        await host.execute({
          op: "parseDocx",
          bytes: toAb("RSS_BLOCKED"),
          priority: "interactive",
        });
      } catch (error) {
        caught = error;
      }
      expect(WorkRefusal.is(caught)).toBe(true);
      if (WorkRefusal.is(caught)) {
        expect(caught.reason).toBe("busy");
        expect(caught.pool).toBe("docx-light");
        expect(httpFailureAnswer(caught)).toMatchObject({
          status: 503,
          code: "service_busy",
          retryable: true,
        });
      }
    } finally {
      host.shutdown();
      held.value();
    }
  });

  test("sequential two-version reads under a shared deadline succeed even when interactiveMaxWaitMs is shorter than the first read", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      interactiveMaxWaitMs: 40,
      interactiveTotalDeadlineMs: 2000,
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      await host.execute({
        op: "parseDocx",
        bytes: toAb("WARM"),
        priority: "background",
      });

      const sharedDeadlineAtMs = host.nowMonotonicMs() + 500;
      const first = v.parse(
        echoResponseSchema,
        await host.execute({
          op: "parseDocx",
          bytes: toAb("SLOW_80MS"),
          priority: "interactive",
          deadlineAtMs: sharedDeadlineAtMs,
        }),
      );
      const second = v.parse(
        echoResponseSchema,
        await host.execute({
          op: "parseDocx",
          bytes: toAb("SLOW_80MS"),
          priority: "interactive",
          deadlineAtMs: sharedDeadlineAtMs,
        }),
      );
      expect(first.echoed).toBe("SLOW_80MS");
      expect(second.echoed).toBe("SLOW_80MS");
    } finally {
      host.shutdown();
    }
  });

  test("parseScannedDocxReadOnly works on both worker path and in-process fallback path", async () => {
    const fixturePath = path.resolve(
      import.meta.dir,
      "../../../../../apps/web/e2e/fixtures/simple.docx",
    );
    const bytes = readFileSync(fixturePath);
    const ab = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    );
    const scanned = (
      await scanUpload({
        bytes: ab,
        declaredMimeType: DOCX_MIME_TYPE,
        fileName: "simple.docx",
      })
    ).unwrap();

    testState.deleteEnv("STELLA_DOCX_PARSER_IN_PROCESS");
    const viaWorker = await parseScannedDocxReadOnly(
      scanned,
      undefined,
      "interactive",
    );
    expect(viaWorker.package.document.content.length).toBeGreaterThan(0);

    testState.setEnv("STELLA_DOCX_PARSER_IN_PROCESS", "1");
    const viaInProcess = await parseScannedDocxReadOnly(
      scanned,
      undefined,
      "interactive",
    );
    expect(viaInProcess.package.document.content).toEqual(
      viaWorker.package.document.content,
    );
  });

  test("raw host execute returns Result.ok and Result.err without throwing", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createRawDocxLightWorkerHost({
      workerPath,
      timeoutMs: 200, // timeout under test
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      const ok = await host.execute({ op: "parseDocx", bytes: toAb("OK") });
      expect(Result.isOk(ok)).toBe(true);

      const err = await host.execute({ op: "parseDocx", bytes: toAb("HANG") });
      expect(Result.isError(err)).toBe(true);
      if (Result.isError(err)) {
        expect(DocumentParserLimitError.is(err.error)).toBe(true);
      }
    } finally {
      host.shutdown();
    }
  });

  test("unknown worker refusal records outcome crashed once, returns 500, and observes failure once", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const observeSpy = spyOn(observeFailureModule, "observeFailure");
    const host = createRawDocxLightWorkerHost({
      workerPath,
      timeoutMs: 5000,
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      const result = await host.execute({
        op: "parseDocx",
        bytes: toAb("UNKNOWN_REFUSAL"),
      });
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(SubprocessError.is(result.error)).toBe(true);
        expect(httpFailureAnswer(result.error).status).toBe(500);
      }
      expect(host.stats().outcomes["parseDocx"]?.crashed).toBe(1);
      expect(observeSpy).toHaveBeenCalledTimes(1);
    } finally {
      observeSpy.mockRestore();
      host.shutdown();
    }
  });

  test("non-cloneable request options return Result.err without throwing and leave the worker usable", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createRawDocxLightWorkerHost({
      workerPath,
      timeoutMs: 5000,
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      const warm = await host.execute({ op: "parseDocx", bytes: toAb("WARM") });
      expect(Result.isOk(warm)).toBe(true);
      const warmPid = Result.isOk(warm)
        ? v.parse(echoResponseSchema, warm.value).pid
        : -1;

      const failed = await host.execute({
        op: "parseDocx",
        bytes: toAb("UNCLONEABLE"),
        options: { uncloneable: () => undefined },
      });
      expect(Result.isError(failed)).toBe(true);
      if (Result.isError(failed)) {
        expect(SubprocessError.is(failed.error)).toBe(true);
        if (SubprocessError.is(failed.error)) {
          expect(failed.error.workerStarted).toBe(false);
        }
        expect(
          classifyReplayFailure(
            replayAdapterError({
              stage: "reparse",
              message: "adapter threw",
              cause: failed.error,
            }),
          ).code,
        ).toBe("unexpected");
      }

      const next = await host.execute({
        op: "parseDocx",
        bytes: toAb("AFTER_UNCLONEABLE"),
      });
      expect(Result.isOk(next)).toBe(true);
      if (Result.isOk(next)) {
        const parsed = v.parse(echoResponseSchema, next.value);
        expect(parsed.echoed).toBe("AFTER_UNCLONEABLE");
        expect(parsed.pid).toBe(warmPid);
      }
    } finally {
      host.shutdown();
    }
  });

  test("preserves XmlResourceLimitError, XmlReadError, and MalformedXmlReferenceError identically between in-process and real worker", async () => {
    const contentTypes =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
    const rels =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';

    const buildZipAb = async (documentXml: string): Promise<ArrayBuffer> => {
      const zip = new ZipArchive();
      zip.set("[Content_Types].xml", contentTypes);
      zip.set("_rels/.rels", rels);
      zip.set("word/document.xml", documentXml);
      const bytes = await zip.generate({ compression: "store" });
      return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      );
    };

    const malformedXmlAb = await buildZipAb(
      '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>unclosed',
    );
    const badEntityAb = await buildZipAb(
      '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&nbsp;</w:t></w:r></w:p></w:body></w:document>',
    );

    const host = createRawDocxLightWorkerHost();
    try {
      // 1. XmlResourceLimitError (malformed markup via extractDocxText)
      const inProcMalformed = await Result.tryPromise({
        try: async () => await extractDocxText(malformedXmlAb),
        catch: (error) => error,
      });
      const workerMalformed = await host.execute({
        op: "extractDocxText",
        bytes: malformedXmlAb,
      });
      expect(Result.isError(inProcMalformed)).toBe(true);
      expect(Result.isError(workerMalformed)).toBe(true);
      if (Result.isError(inProcMalformed) && Result.isError(workerMalformed)) {
        expect(XmlResourceLimitError.is(inProcMalformed.error)).toBe(true);
        expect(XmlResourceLimitError.is(workerMalformed.error)).toBe(true);
        if (
          XmlResourceLimitError.is(inProcMalformed.error) &&
          XmlResourceLimitError.is(workerMalformed.error)
        ) {
          expect(workerMalformed.error._tag).toBe(inProcMalformed.error._tag);
          expect(workerMalformed.error.limit).toBe(inProcMalformed.error.limit);
          expect(workerMalformed.error.message).toBe(
            inProcMalformed.error.message,
          );
        }
      }

      // 2. MalformedXmlReferenceError (undeclared entity via parseDocx)
      const inProcEntity = await Result.tryPromise({
        try: async () => await parseDocx(badEntityAb),
        catch: (error) => error,
      });
      const workerEntity = await host.execute({
        op: "parseDocx",
        bytes: badEntityAb,
      });
      expect(Result.isError(inProcEntity)).toBe(true);
      expect(Result.isError(workerEntity)).toBe(true);
      if (Result.isError(inProcEntity) && Result.isError(workerEntity)) {
        expect(MalformedXmlReferenceError.is(inProcEntity.error)).toBe(true);
        expect(MalformedXmlReferenceError.is(workerEntity.error)).toBe(true);
        if (
          MalformedXmlReferenceError.is(inProcEntity.error) &&
          MalformedXmlReferenceError.is(workerEntity.error)
        ) {
          expect(workerEntity.error._tag).toBe(inProcEntity.error._tag);
          expect(workerEntity.error.kind).toBe(inProcEntity.error.kind);
          expect(workerEntity.error.part).toBe(inProcEntity.error.part);
        }
      }

      // 3. XmlReadError (undeclared entity via extractDocxText)
      const inProcXmlRead = await Result.tryPromise({
        try: async () => await extractDocxText(badEntityAb),
        catch: (error) => error,
      });
      const workerXmlRead = await host.execute({
        op: "extractDocxText",
        bytes: badEntityAb,
      });
      expect(Result.isError(inProcXmlRead)).toBe(true);
      expect(Result.isError(workerXmlRead)).toBe(true);
      if (Result.isError(inProcXmlRead) && Result.isError(workerXmlRead)) {
        expect(XmlReadError.is(inProcXmlRead.error)).toBe(true);
        expect(XmlReadError.is(workerXmlRead.error)).toBe(true);
        if (
          XmlReadError.is(inProcXmlRead.error) &&
          XmlReadError.is(workerXmlRead.error)
        ) {
          expect(workerXmlRead.error._tag).toBe(inProcXmlRead.error._tag);
        }
      }

      // Exhaustive compile-time table covering every non-unknown kind of
      // SerializedDocxRefusal through serializeRefusal + reconstructRefusal:
      // adding a new refusal kind without a test case fails to compile.
      const refusalCases: Record<
        Exclude<SerializedDocxRefusal["kind"], "unknown">,
        {
          readonly error: unknown;
          readonly check: (rebuilt: DocxTypedRefusalError | null) => void;
        }
      > = {
        DocxArchiveError: {
          error: new DocxArchiveError({
            reason: "load-failed",
            message: "corrupt",
          }),
          check: (rebuilt) => {
            expect(DocxArchiveError.is(rebuilt)).toBe(true);
            if (DocxArchiveError.is(rebuilt)) {
              expect(rebuilt.reason).toBe("load-failed");
            }
          },
        },
        DocxEncryptionError: {
          error: Object.assign(new Error("encrypted"), {
            _tag: "DocxEncryptionError",
            code: "PASSWORD_PROTECTED",
          }),
          check: (rebuilt) => {
            expect(DocxArchiveError.is(rebuilt)).toBe(true);
            if (DocxArchiveError.is(rebuilt)) {
              expect(rebuilt.reason).toBe("load-failed");
            }
          },
        },
        DocxParseError: {
          error: Object.assign(new Error("parse failed"), {
            _tag: "DocxParseError",
          }),
          check: (rebuilt) => {
            expect(DocxArchiveError.is(rebuilt)).toBe(true);
            if (DocxArchiveError.is(rebuilt)) {
              expect(rebuilt.reason).toBe("load-failed");
            }
          },
        },
        FolioDocxPackageInspectionError: {
          error: new FolioDocxPackageInspectionError({
            code: "part-not-found",
            message: "missing",
          }),
          check: (rebuilt) => {
            expect(FolioDocxPackageInspectionError.is(rebuilt)).toBe(true);
            if (FolioDocxPackageInspectionError.is(rebuilt)) {
              expect(rebuilt.code).toBe("part-not-found");
            }
          },
        },
        InvalidBilingualDocumentOptionsError: {
          error: new InvalidBilingualDocumentOptionsError({
            option: "tableLayout",
            message: "invalid",
          }),
          check: (rebuilt) => {
            expect(InvalidBilingualDocumentOptionsError.is(rebuilt)).toBe(true);
            if (InvalidBilingualDocumentOptionsError.is(rebuilt)) {
              expect(rebuilt.option).toBe("tableLayout");
            }
          },
        },
        InvalidFolioOptionsError: {
          error: new InvalidFolioOptionsError({
            entry: "parseDocx",
            path: "options",
            reason: "invalid",
            message: "invalid",
          }),
          check: (rebuilt) => {
            expect(InvalidFolioOptionsError.is(rebuilt)).toBe(true);
            if (InvalidFolioOptionsError.is(rebuilt)) {
              expect(rebuilt.entry).toBe("parseDocx");
              expect(rebuilt.path).toBe("options");
              expect(rebuilt.reason).toBe("invalid");
            }
          },
        },
        XmlResourceLimitError: {
          error: new XmlResourceLimitError({
            message:
              "XML resource preflight could not safely scan malformed markup",
            limit: "syntax",
            partPath: "word/document.xml",
            observed: 1,
            allowed: 0,
          }),
          check: (rebuilt) => {
            expect(XmlResourceLimitError.is(rebuilt)).toBe(true);
            if (XmlResourceLimitError.is(rebuilt)) {
              expect(rebuilt.limit).toBe("syntax");
              expect(rebuilt.partPath).toBe("word/document.xml");
            }
          },
        },
        XmlReadError: {
          error: new XmlReadError({ message: "bad", reason: "markup" }),
          check: (rebuilt) => {
            expect(XmlReadError.is(rebuilt)).toBe(true);
            if (XmlReadError.is(rebuilt)) {
              expect(rebuilt.reason).toBe("markup");
            }
          },
        },
        MalformedXmlReferenceError: {
          error: new MalformedXmlReferenceError({
            message: "bad ref",
            kind: "undeclaredEntity",
            part: "word/document.xml",
            offset: 12,
            reference: "nbsp",
          }),
          check: (rebuilt) => {
            expect(MalformedXmlReferenceError.is(rebuilt)).toBe(true);
            if (MalformedXmlReferenceError.is(rebuilt)) {
              expect(rebuilt.kind).toBe("undeclaredEntity");
              expect(rebuilt.part).toBe("word/document.xml");
              expect(rebuilt.offset).toBe(12);
              expect(rebuilt.reference).toBe("nbsp");
            }
          },
        },
        ZipError: {
          error: new ZipError({
            message: "bad zip",
            reason: "malformed",
            path: "word/document.xml",
          }),
          check: (rebuilt) => {
            expect(ZipError.is(rebuilt)).toBe(true);
            if (ZipError.is(rebuilt)) {
              expect(rebuilt.reason).toBe("malformed");
              expect(rebuilt.path).toBe("word/document.xml");
            }
          },
        },
      };

      for (const [kind, entry] of Object.entries(refusalCases)) {
        const serialized = serializeRefusal(entry.error);
        expect<string>(serialized.kind).toBe(kind);
        entry.check(reconstructRefusal(serialized));
      }
      expect(
        reconstructRefusal(serializeRefusal(new Error("boom"))),
      ).toBeNull();
    } finally {
      host.shutdown();
    }
  });

  test("cold worker started inside a transaction scope answers without deadlocking on afterTransactionsEnd", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createRawDocxLightWorkerHost({
      workerPath,
      timeoutMs: 2000, // timeout under test
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      const result = await withDeferredCommitEffects(
        async () =>
          await host.execute({ op: "parseDocx", bytes: toAb("IN_TX") }),
        () => false,
      );
      expect(Result.isOk(result)).toBe(true);
      if (Result.isOk(result)) {
        expect(v.parse(echoResponseSchema, result.value).echoed).toBe("IN_TX");
      }
    } finally {
      host.shutdown();
    }
  });

  test("slow file read shortens the parser deadline from the shared request budget before the edge limit", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createRawDocxLightWorkerHost({
      workerPath,
      timeoutMs: 2000, // timeout under test
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      // Warm the worker so cold-start latency does not distort the budget math.
      const warm = await host.execute({ op: "parseDocx", bytes: toAb("WARM") });
      expect(Result.isOk(warm)).toBe(true);

      let nowMs = 0;
      const budget = createRequestBudget({
        workMs: 400, // timeout under test
        signal: new AbortController().signal,
        clock: {
          now: () => nowMs,
          expiry: (ms) => AbortSignal.timeout(ms),
        },
      });

      // Simulate a slow storage read consuming 250 ms of the 400 ms request budget.
      nowMs = 250;
      const remaining = budget.remaining();
      expect(Result.isOk(remaining)).toBe(true);
      if (Result.isError(remaining)) {
        return;
      }
      expect(remaining.value).toBe(150);

      // Parse would succeed under the host's 2000 ms base limit, but the
      // shortened budget deadline cuts it off before the edge limit and
      // answers retryable busy.
      const result = await settledWithin(
        host.execute({
          op: "parseDocx",
          bytes: toAb("HANG"),
          priority: "interactive",
          signal: budget.signal,
          deadlineAtMs: host.nowMonotonicMs() + remaining.value,
        }),
        {
          description: "shortened parser deadline to answer before edge limit",
          timeoutMs: 1200, // timeout under test
        },
      );

      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        const handlerError = docxParserRefusalHandlerError(result.error);
        expect(handlerError?.status).toBe(503);
        expect(handlerError?.code).toBe("service_busy");
      }
    } finally {
      host.shutdown();
    }
  });

  test("worker that sleeps before ready until timeout answers busy (503 service_busy), not document timeout", async () => {
    const workerPath = makeTempWorker(`
      // Never sends { ready: true }; holds an active timer so the process
      // stays alive on Linux and macOS until the host's call timeout kills it.
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    `);
    const host = createRawDocxLightWorkerHost({
      workerPath,
      timeoutMs: 150, // timeout under test
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      const result = await host.execute({
        op: "parseDocx",
        bytes: toAb("SLOW_START"),
        priority: "interactive",
      });
      expect(host.stats().outcomes["parseDocx"]?.busy).toBe(1);
      expect(host.stats().outcomes["parseDocx"]?.crashed).toBe(0);
      expect(host.stats().outcomes["parseDocx"]?.timeout).toBe(0);
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(WorkRefusal.is(result.error)).toBe(true);
        if (WorkRefusal.is(result.error)) {
          expect(result.error.reason).toBe("busy");
          expect(result.error.pool).toBe("docx-light");
        }
        const handlerError = docxParserRefusalHandlerError(result.error);
        expect(handlerError?.status).toBe(503);
        expect(handlerError?.code).toBe("service_busy");
        expect(classifyCourtDocxBrakeError(result.error)).toEqual({
          kind: "rollback",
        });
        expect(
          classifyReplayFailure(
            replayAdapterError({
              stage: "reparse",
              message: "adapter threw",
              cause: result.error,
            }),
          ).code,
        ).toBe("writer-retryable");
      }
    } finally {
      host.shutdown();
    }
  });

  test("worker that exceeds memory limit before ready answers busy, while ready worker over memory stays document memory limit", async () => {
    const preReadyOomPath = makeTempWorker(`
      // Never sends { ready: true }; exhausts memory during boot.
      const sink: Uint8Array[] = [];
      while (true) {
        const block = new Uint8Array(8 * 1024 * 1024);
        block.fill(1);
        sink.push(block);
      }
    `);
    const preReadyHost = createRawDocxLightWorkerHost({
      workerPath: preReadyOomPath,
      timeoutMs: 10_000,
      maxRssBytes: 192 * 1024 * 1024,
    });
    try {
      const preResult = await preReadyHost.execute({
        op: "parseDocx",
        bytes: toAb("BOOT_OOM"),
        priority: "background",
      });
      expect(Result.isError(preResult)).toBe(true);
      if (Result.isError(preResult)) {
        expect(WorkRefusal.is(preResult.error)).toBe(true);
        if (WorkRefusal.is(preResult.error)) {
          expect(preResult.error.reason).toBe("busy");
          expect(preResult.error.pool).toBe("docx-light");
        }
        expect(classifyCourtDocxBrakeError(preResult.error)).toEqual({
          kind: "rollback",
        });
      }
    } finally {
      preReadyHost.shutdown();
    }

    // Ready worker over memory stays the document's fault.
    const readyOomPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const readyHost = createRawDocxLightWorkerHost({
      workerPath: readyOomPath,
      timeoutMs: 10_000,
      maxRssBytes: 192 * 1024 * 1024,
    });
    try {
      const readyResult = await readyHost.execute({
        op: "parseDocx",
        bytes: toAb("OOM"),
        priority: "background",
      });
      expect(Result.isError(readyResult)).toBe(true);
      if (Result.isError(readyResult)) {
        expect(DocumentParserLimitError.is(readyResult.error)).toBe(true);
        if (DocumentParserLimitError.is(readyResult.error)) {
          expect(readyResult.error.reason).toBe("memory");
        }
        expect(classifyCourtDocxBrakeError(readyResult.error)).toEqual({
          kind: "failed",
          reason: "docx-brake:memory",
        });
      }
    } finally {
      readyHost.shutdown();
    }
  });

  test("worker that closes input at once without ready carries workerStarted false and stops replay as infrastructure", async () => {
    const workerPath = makeTempWorker(`
      process.stdin.destroy();
      process.exit(0);
    `);
    const host = createRawDocxLightWorkerHost({
      workerPath,
      timeoutMs: 5000,
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      const result = await host.execute({
        op: "parseDocx",
        bytes: toAb("CLOSED_STDIN"),
        priority: "background",
        caller: "court",
      });
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(SubprocessError.is(result.error)).toBe(true);
        if (SubprocessError.is(result.error)) {
          expect(result.error.workerStarted).toBe(false);
        }
        // Interactively, a worker dying before ready is our 500 error, never a
        // 422 "document too large" refusal.
        expect(docxParserRefusalHandlerError(result.error)).toBeNull();
        expect(httpFailureAnswer(result.error).status).toBe(500);
        expect(classifyCourtDocxBrakeError(result.error)).toEqual({
          kind: "rollback",
        });
        expect(
          classifyReplayFailure(
            replayAdapterError({
              stage: "reparse",
              message: "adapter threw",
              cause: result.error,
            }),
          ).code,
        ).toBe("unexpected");
      }
    } finally {
      host.shutdown();
    }
  });

  test("worker that sends ready then exits 1 immediately always reports workerStarted true across repeated runs", async () => {
    const workerPath = makeTempWorker(`
      import { serialize } from "node:v8";
      const payload = serialize({ ready: true });
      const frame = new Uint8Array(4 + payload.byteLength);
      new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
      frame.set(payload, 4);
      process.stdout.write(frame, () => {
        process.exit(1);
      });
    `);
    const host = createRawDocxLightWorkerHost({
      workerPath,
      timeoutMs: 5000,
      maxRssBytes: 256 * 1024 * 1024,
    });
    try {
      for (let i = 0; i < 8; i += 1) {
        const result = await host.execute({
          op: "parseDocx",
          bytes: toAb(`READY_EXIT_${String(i)}`),
          priority: "background",
          caller: "court",
        });
        expect(Result.isError(result)).toBe(true);
        if (Result.isError(result)) {
          expect(SubprocessError.is(result.error)).toBe(true);
          if (SubprocessError.is(result.error)) {
            expect(result.error.workerStarted).toBe(true);
          }
          expect(classifyCourtDocxBrakeError(result.error)).toEqual({
            kind: "failed",
            reason: "docx-brake:crash",
          });
        }
      }
    } finally {
      host.shutdown();
    }
  });

  test("logs one ERROR line at 3 consecutive unready starts, rate-limits hourly, ignores shortened deadlines, and resets after a ready start", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "docx-unready-streak-"));
    const modeFile = path.join(dir, "mode.txt");
    writeFileSync(modeFile, "hang-unready", "utf-8");
    const workerPath = path.join(dir, "worker.ts");
    writeFileSync(
      workerPath,
      `
      import { readFileSync } from "node:fs";
      import { deserialize, serialize } from "node:v8";
      const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
      if (mode === "hang-unready") {
        await new Promise((resolve) => setTimeout(resolve, 60_000));
      } else if (mode === "exit-unready") {
        process.exit(1);
      } else {
        const writeFrame = (obj: unknown) => {
          const payload = serialize(obj);
          const frame = new Uint8Array(4 + payload.byteLength);
          new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
          frame.set(payload, 4);
          process.stdout.write(frame);
        };
        writeFrame({ ready: true });
        let buffered = new Uint8Array(0);
        for await (const chunk of Bun.stdin.stream()) {
          const merged = new Uint8Array(buffered.byteLength + chunk.byteLength);
          merged.set(buffered);
          merged.set(chunk, buffered.byteLength);
          buffered = merged;
          while (buffered.byteLength >= 4) {
            const len = new DataView(buffered.buffer, buffered.byteOffset, buffered.byteLength).getUint32(0, false);
            if (buffered.byteLength < 4 + len) break;
            const req = deserialize(buffered.subarray(4, 4 + len)) as { id: number };
            buffered = buffered.subarray(4 + len);
            writeFrame({
              id: req.id,
              ok: true,
              result: { echoed: "OK", pid: process.pid },
              rssBytes: 600 * 1024 * 1024,
            });
          }
        }
      }
      `,
      "utf-8",
    );

    let fakeNow = 10_000_000;
    const errorSpy = spyOn(logger, "error");
    const streakCalls = () =>
      errorSpy.mock.calls.filter(
        ([event]) => event === "docx_parser.worker_unready_streak",
      );

    // Give the host a full HAPPY_PATH_TIMEOUT_MS budget so the GOOD start
    // never races a short timeout on a loaded CI runner.
    const host = createRawDocxLightWorkerHost({
      workerPath,
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      maxRssBytes: 256 * 1024 * 1024,
      softRecycleRssBytes: 256 * 1024 * 1024,
      nowMs: () => fakeNow,
    });
    try {
      // Three shortened interactive deadlines ending before ready must NOT
      // count as unready starts (0 ERROR lines).
      for (let i = 0; i < 3; i += 1) {
        const res = await host.execute({
          op: "parseDocx",
          bytes: toAb(`SHORT_${String(i)}`),
          priority: "interactive",
          deadlineAtMs: host.nowMonotonicMs() + 80,
        });
        expect(Result.isError(res)).toBe(true);
      }
      expect(streakCalls()).toHaveLength(0);

      // 1 & 2 real unready starts (exiting before ready): silent.
      writeFileSync(modeFile, "exit-unready", "utf-8");
      expect(
        Result.isError(
          await host.execute({ op: "parseDocx", bytes: toAb("U1") }),
        ),
      ).toBe(true);
      expect(
        Result.isError(
          await host.execute({ op: "parseDocx", bytes: toAb("U2") }),
        ),
      ).toBe(true);
      expect(streakCalls()).toHaveLength(0);

      // 3rd in a row: one ERROR line.
      expect(
        Result.isError(
          await host.execute({ op: "parseDocx", bytes: toAb("U3") }),
        ),
      ).toBe(true);
      expect(streakCalls()).toHaveLength(1);
      expect(streakCalls().at(0)?.at(1)).toEqual({
        consecutiveUnreadyStarts: 3,
        op: "parseDocx",
      });

      // 4th immediately after (within 1 hour): rate-limited, still 1 line.
      expect(
        Result.isError(
          await host.execute({ op: "parseDocx", bytes: toAb("U4") }),
        ),
      ).toBe(true);
      expect(streakCalls()).toHaveLength(1);

      // After 1 hour: 5th emits a second ERROR line.
      fakeNow += 60 * 60 * 1000;
      expect(
        Result.isError(
          await host.execute({ op: "parseDocx", bytes: toAb("U5") }),
        ),
      ).toBe(true);
      expect(streakCalls()).toHaveLength(2);
      expect(streakCalls().at(1)?.at(1)).toEqual({
        consecutiveUnreadyStarts: 5,
        op: "parseDocx",
      });

      // One good start (with full HAPPY_PATH_TIMEOUT_MS) resets the streak and
      // soft-recycles afterwards.
      writeFileSync(modeFile, "ready", "utf-8");
      const ok = await host.execute({ op: "parseDocx", bytes: toAb("GOOD") });
      expect(Result.isOk(ok)).toBe(true);

      // Advance past hourly cooldown; 2 more unready starts stay silent because
      // the good start reset the streak to 0.
      fakeNow += 60 * 60 * 1000;
      writeFileSync(modeFile, "exit-unready", "utf-8");
      expect(
        Result.isError(
          await host.execute({ op: "parseDocx", bytes: toAb("R1") }),
        ),
      ).toBe(true);
      expect(
        Result.isError(
          await host.execute({ op: "parseDocx", bytes: toAb("R2") }),
        ),
      ).toBe(true);
      expect(streakCalls()).toHaveLength(2);

      // 3rd unready start after the good start emits again with count 3.
      expect(
        Result.isError(
          await host.execute({ op: "parseDocx", bytes: toAb("R3") }),
        ),
      ).toBe(true);
      expect(streakCalls()).toHaveLength(3);
      expect(streakCalls().at(2)?.at(1)).toEqual({
        consecutiveUnreadyStarts: 3,
        op: "parseDocx",
      });

      // Also prove a real base-timeout unready streak (no shortened deadline)
      // emits at 3 in a row on a dedicated host.
      writeFileSync(modeFile, "hang-unready", "utf-8");
      const timeoutHost = createRawDocxLightWorkerHost({
        workerPath,
        timeoutMs: 120, // timeout under test
        maxRssBytes: 256 * 1024 * 1024,
        nowMs: () => fakeNow,
      });
      try {
        for (let i = 0; i < 3; i += 1) {
          expect(
            Result.isError(
              await timeoutHost.execute({
                op: "parseDocx",
                bytes: toAb(`T_${String(i)}`),
              }),
            ),
          ).toBe(true);
        }
        expect(streakCalls()).toHaveLength(4);
        expect(streakCalls().at(3)?.at(1)).toEqual({
          consecutiveUnreadyStarts: 3,
          op: "parseDocx",
        });
      } finally {
        timeoutHost.shutdown();
      }
    } finally {
      errorSpy.mockRestore();
      host.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
