import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { walkAuditLogPages } from "@/api/lib/db/read-all-pages";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { resolveHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { DOCUMENT_BYTES_ADMISSION } from "@/api/lib/load/document-bytes-admission";
import { deliverLogExport } from "@/api/lib/log-export/deliver";
import type {
  LogExportDependencies,
  LogExportError,
} from "@/api/lib/log-export/deliver";
import { withLogExportTurn } from "@/api/lib/log-export/turn";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createLogExportStorage } from "@/api/tests/helpers/log-export-storage";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const ORGANIZATION_ID = toSafeId<"organization">("organization_test");
const PAGE_ROWS = 2;
/** Where the count was taken: newer than every entry. */
const START = "start";
/** Newest first; the cursor is the entry itself. */
const ENTRIES = ["5", "4", "3", "2", "1"];

type ExportOptions = {
  after?: string;
  part?: number;
  /** Whether the person may read the page asked for, counted from 0. */
  mayRead?: (page: number) => boolean;
  /** The same for all the file holds: 0 before it is stored, 1 for its link. */
  mayReceive?: (check: number) => boolean;
  signal?: AbortSignal;
  /** Milliseconds the clock moves on with each look at it. */
  tick?: number;
  readRows?: (
    cursor: string,
    limit: number,
  ) => Promise<Result<string[], LogExportError>>;
  withTurn?: LogExportDependencies["withTurn"];
  openUpload?: LogExportDependencies["openUpload"];
};

/** A permission as the checks find it, one answer after the other. */
const inTurn = (allowed: (index: number) => boolean) => {
  let index = 0;
  return async () => {
    const answer = allowed(index);
    index += 1;
    return await Promise.resolve(answer);
  };
};

const readEntries: NonNullable<ExportOptions["readRows"]> = async (
  cursor,
  limit,
) => {
  const start = cursor === START ? 0 : ENTRIES.indexOf(cursor) + 1;
  return await Promise.resolve(Result.ok(ENTRIES.slice(start, start + limit)));
};

const runExport = async ({
  after = START,
  part = 1,
  mayRead = () => true,
  mayReceive = () => true,
  signal = new AbortController().signal,
  tick = 0,
  readRows = readEntries,
  withTurn,
  openUpload,
}: ExportOptions = {}) => {
  let now = 0;
  const storage = createLogExportStorage({
    monotonic: () => {
      now += tick;
      return now;
    },
  });
  const events: AuditEvent[] = [];
  const { safeDb } = createScopedDbMock({});
  const result = await Result.gen(() =>
    deliverLogExport<string>({
      safeDb,
      recordAuditEvent: auditRecorderDouble((recorded) => {
        events.push(...recorded);
      }),
      organizationId: ORGANIZATION_ID,
      workspaceId: null,
      userId: toSafeId<"user">("user_test"),
      session: { id: "session_test" },
      resource: {
        resourceType: AUDIT_RESOURCE_TYPE.AUDIT_LOG,
        resourceId: "log",
      },
      content: "audit_log",
      format: "csv",
      part,
      file: {
        contentType: "text/csv; charset=utf-8",
        opening: "head",
        page: (rows, offset) => `|${String(offset)}:${rows.join(",")}`,
        closing: "|end",
      },
      walk: async (pages) =>
        await walkAuditLogPages<string, LogExportError>({
          ...pages,
          pageRows: PAGE_ROWS,
          after,
          readRows: async (cursor, limit) =>
            (
              await pages.safeDb(async () => await readRows(cursor, limit))
            ).andThen((rows) => rows),
          cursorForRow: (row) => row,
        }),
      mayRead: inTurn(mayRead),
      mayReceive: inTurn(mayReceive),
      signal,
      dependencies: {
        ...storage.dependencies,
        ...(withTurn === undefined ? {} : { withTurn }),
        ...(openUpload === undefined ? {} : { openUpload }),
      },
    }),
  );
  return { result, events, files: storage.files };
};

const started = (events: readonly AuditEvent[]) =>
  events.filter(({ action }) => action === AUDIT_ACTION.ACCESS);
const delivered = (events: readonly AuditEvent[]) =>
  events.filter(({ action }) => action === AUDIT_ACTION.DOWNLOAD);

describe("delivering a log export", () => {
  test("one file carries every entry, and the delivery records the count", async () => {
    const { result, events, files } = await runExport();

    const [file] = files;
    expect(files).toHaveLength(1);
    expect(file?.text).toBe("head|0:5,4|2:3,2|4:1|end");
    expect(file?.key.startsWith(`exports/${ORGANIZATION_ID}/`)).toBe(true);
    expect(result.unwrap()).toEqual({
      downloadUrl: `https://storage.example.test/${String(file?.key)}`,
      fileName: "audit-logs.csv",
      rowCount: ENTRIES.length,
      nextCursor: null,
    });
    expect(started(events)).toHaveLength(1);
    expect(delivered(events)).toHaveLength(1);
    expect(delivered(events).at(0)?.metadata).toMatchObject({
      rowCount: ENTRIES.length,
      part: 1,
    });
  });

  test("a file past its reading time closes whole and the next one goes on", async () => {
    const tick = LIMITS.logExportReadBudgetMs;
    const texts: string[] = [];
    const names: string[] = [];
    let rows = 0;
    let after: string | null = START;
    let part = 1;
    do {
      const run: Awaited<ReturnType<typeof runExport>> = await runExport({
        after,
        part,
        tick,
      });
      const { nextCursor, fileName, rowCount } = run.result.unwrap();
      texts.push(...run.files.map(({ text }) => text));
      names.push(fileName);
      rows += rowCount;
      after = nextCursor;
      part += 1;
    } while (after !== null);

    expect(texts).toEqual(["head|0:5,4|end", "head|0:3,2|end", "head|0:1|end"]);
    expect(names).toEqual([
      "audit-logs-1.csv",
      "audit-logs-2.csv",
      "audit-logs-3.csv",
    ]);
    expect(rows).toBe(ENTRIES.length);
  });

  test("a read that fails half way stores no file and records no delivery", async () => {
    const failure = new HandlerError({ status: 503, message: "Unavailable" });
    const { result, events, files } = await runExport({
      readRows: async (cursor, limit) =>
        cursor === START
          ? await readEntries(cursor, limit)
          : Result.err(failure),
    });

    expect(result).toEqual(Result.err(failure));
    expect(files).toEqual([]);
    expect(started(events)).toHaveLength(1);
    expect(delivered(events)).toEqual([]);
  });

  test("a person who loses the log between two pages gets no file", async () => {
    const read: string[] = [];
    const { result, events, files } = await runExport({
      mayRead: (page) => page === 0,
      readRows: async (cursor, limit) => {
        read.push(cursor);
        return await readEntries(cursor, limit);
      },
    });

    expect(result.isErr() && result.error).toMatchObject({ status: 404 });
    expect(read).toEqual([START]);
    expect(files).toEqual([]);
    expect(delivered(events)).toEqual([]);
  });

  test("a file that holds what the person may no longer read is not stored", async () => {
    const { result, events, files } = await runExport({
      mayReceive: () => false,
    });

    expect(result.isErr() && result.error).toMatchObject({ status: 404 });
    expect(files).toEqual([]);
    expect(delivered(events)).toEqual([]);
  });

  test("a person who loses the log as the file is stored gets no link", async () => {
    const { result, events } = await runExport({
      mayReceive: (check) => check === 0,
    });

    expect(result.isErr() && result.error).toMatchObject({ status: 404 });
    expect(delivered(events)).toEqual([]);
  });

  test("an export nobody waits for reads no further and stores no file", async () => {
    const controller = new AbortController();
    const read: string[] = [];
    const { result, files } = await runExport({
      signal: controller.signal,
      readRows: async (cursor, limit) => {
        read.push(cursor);
        controller.abort();
        return await readEntries(cursor, limit);
      },
    });

    expect(result.isErr() && result.error).toMatchObject({
      code: "request_aborted",
    });
    expect(read).toEqual([START]);
    expect(files).toEqual([]);
  });

  test("only storage that fails answers as a failure of storage", async () => {
    const { result, events } = await runExport({
      openUpload: () => ({
        write: async () => await Promise.reject(new TypeError("Unreachable")),
        end: async () => await Promise.resolve(),
      }),
    });

    expect(result.isErr() && result.error).toMatchObject({ status: 502 });
    expect(delivered(events)).toEqual([]);
  });

  test("an export nobody waits for while memory is busy never starts", async () => {
    const release = await DOCUMENT_BYTES_ADMISSION.acquire(
      LIMITS.documentBytesInFlight,
      LIMITS.documentBytesAdmissionWaitMs,
    );
    const controller = new AbortController();
    try {
      const { result, events, files } = await runExport({
        signal: controller.signal,
        withTurn: async ({ run }) => {
          const running = run(new AbortController().signal);
          controller.abort();
          return Result.ok(await running);
        },
      });

      expect(result.isErr() && result.error).toMatchObject({
        code: "request_aborted",
      });
      expect(events).toEqual([]);
      expect(files).toEqual([]);
    } finally {
      release?.();
    }
  });

  test("an export whose turn cannot be asked for answers as unavailable", async () => {
    const { result, events, files } = await runExport({
      withTurn: async (options) =>
        await withLogExportTurn({
          ...options,
          redis: {
            send: async () =>
              await Promise.reject(new TypeError("Connection refused")),
          },
        }),
    });

    expect(result.isErr() && resolveHandlerError(result.error)).toMatchObject({
      status: 503,
    });
    expect(events).toEqual([]);
    expect(files).toEqual([]);
  });

  test("a second export of the same person is refused before it starts", async () => {
    const { result, events, files } = await runExport({
      withTurn: async () =>
        await Promise.resolve(
          Result.err(
            new ActionAdmissionError({
              message: "Busy",
              reason: "busy",
              retryAfterMs: 5000,
            }),
          ),
        ),
    });

    expect(result.isErr() && result.error).toMatchObject({
      status: 429,
      code: "rate_limited",
      retryAfterMs: 5000,
    });
    expect(events).toEqual([]);
    expect(files).toEqual([]);
  });

  test("a file whose turn is lost closes whole and the next one goes on", async () => {
    const { result, files } = await runExport({
      withTurn: async ({ run }) =>
        Result.ok(await run(AbortSignal.abort("lost"))),
    });

    expect(files.map(({ text }) => text)).toEqual(["head|0:5,4|end"]);
    expect(result.unwrap()).toMatchObject({ rowCount: 2, nextCursor: "4" });
  });
});
