import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { DocxArchiveError } from "@stll/docx-utils";
import {
  docxToMarkdown,
  extractDocumentStyleSetFromDocx,
  extractDocxText,
  parseDocx,
  readBilingualDocx,
} from "@stll/folio-core/server";

import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { defineEndpoint } from "@/api/lib/endpoints";
import { resolveHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { httpFailureAnswer } from "@/api/lib/errors/http-failure-answer";
import { SubprocessError } from "@/api/lib/errors/tagged-errors";
import {
  DOCUMENT_PARSER_LIMIT_CODE,
  DOCUMENT_PARSER_LIMIT_MESSAGE,
  DocumentParserLimitError,
} from "@/api/lib/file-scan/docx-parser-errors";
import {
  createDocxLightWorkerHost,
  DOCX_PARSER_VERSION,
} from "@/api/lib/file-scan/docx-parser-host";
import {
  admitWork,
  readChildWorkerBudgetMetrics,
  resetWorkAdmissionForTesting,
  WorkRefusal,
} from "@/api/lib/load/work-admission";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { serveForTest } from "@/api/tests/helpers/test-server";

import rootManifest from "../../../../../package.json" with { type: "json" };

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
    if (marker === "SLOW_20MS") {
      await Bun.sleep(20);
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
      timeoutMs: 300,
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
    });
    const answer = httpFailureAnswer(refusal);
    expect(answer.status).toBe(503);
    expect(answer.retryable).toBe(true);
    expect(answer.retryAfterSeconds).toBe(3);
  });

  test("idle persistent worker holds its RSS reservation and is cleanly evicted when another pool needs budget", async () => {
    const workerPath = makeTempWorker(SYNTHETIC_BINARY_STANDIN_WORKER);
    const host = createDocxLightWorkerHost({
      workerPath,
      timeoutMs: 5000,
      maxRssBytes: 512 * 1024 * 1024,
    });
    try {
      await host.execute({ op: "parseDocx", bytes: toAb("WARM") });
      expect(host.stats().workerAlive).toBe(true);
      expect(readChildWorkerBudgetMetrics().bytesInFlight).toBe(
        512 * 1024 * 1024,
      );

      // Acquire docx-heavy (896 MiB) + pdf-render (512 MiB) = 1408 MiB:
      // idle light worker (512 MiB) must be evicted so total stays <= 1408 MiB.
      const releaseHeavy = Promise.withResolvers<undefined>();
      const heavyEntered = Promise.withResolvers<undefined>();
      const heavy = admitWork({
        pool: "docx-heavy",
        kind: "compare",
        run: async () => {
          heavyEntered.resolve(undefined);
          await releaseHeavy.promise;
        },
      });
      await heavyEntered.promise;
      expect(readChildWorkerBudgetMetrics().bytesInFlight).toBe(
        1408 * 1024 * 1024,
      );

      const pdf = await admitWork({
        pool: "pdf-render",
        kind: "pdf",
        run: async () => {
          expect(host.stats().workerAlive).toBe(false);
          expect(readChildWorkerBudgetMetrics().bytesInFlight).toBe(
            1408 * 1024 * 1024,
          );
          return "ok";
        },
      });
      expect(pdf.isOk()).toBe(true);
      releaseHeavy.resolve(undefined);
      await heavy;
      expect(readChildWorkerBudgetMetrics().bytesInFlight).toBe(0);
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

  test("deep-equality: all 5 light operations return identical results in-process and through the binary worker", async () => {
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
});
