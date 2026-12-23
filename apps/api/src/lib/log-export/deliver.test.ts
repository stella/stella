import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { walkAuditLogPages } from "@/api/lib/db/read-all-pages";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { deliverLogExport } from "@/api/lib/log-export/deliver";
import type { LogExportError } from "@/api/lib/log-export/deliver";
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
  allowed?: boolean;
  /** Milliseconds the clock moves on with each look at it. */
  tick?: number;
  readRows?: (
    cursor: string,
    limit: number,
  ) => Promise<Result<string[], LogExportError>>;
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
  allowed = true,
  tick = 0,
  readRows = readEntries,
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
          readRows,
          cursorForRow: (row) => row,
        }),
      mayReceive: async () => await Promise.resolve(allowed),
      dependencies: storage.dependencies,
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

  test("a person who may no longer read the log gets no link", async () => {
    const { result, events } = await runExport({ allowed: false });

    expect(result.isErr() && result.error).toMatchObject({ status: 404 });
    expect(delivered(events)).toEqual([]);
  });
});
