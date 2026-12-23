import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { user as authUser } from "@/api/db/auth-schema";
import { auditLogs, featureEnrolments, timeEntries } from "@/api/db/schema";
import { createSafeDb, readInSnapshot } from "@/api/db/scoped";
import { toResponse } from "@/api/http/respond";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { readAllPages } from "@/api/lib/db/read-all-pages";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  CarryTextFile,
  TextFile,
} from "@/api/lib/file-delivery/text-file";
import { LIMITS } from "@/api/lib/limits";
import { DOCUMENT_BYTES_ADMISSION } from "@/api/lib/load/document-bytes-admission";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { pagedExportRoutes } from "../../../../../scripts/export-read-rule";
import exportCsv, { exportCsvHandler } from "./csv/export";
import type { TimeEntryExportHandlerProps } from "./export-query";
import exportLedes, { exportLedesHandler } from "./ledes/export";
import exportPdf, { exportPdfHandler } from "./pdf/export";

// timeout: inserts and exports more than ten thousand entries on PGlite
setDefaultTimeout(120_000);

/** One hour at this rate, so N entries total N times ten. */
const RATE = cents(1000);
const DAYS = ["2031-03-01", "2031-03-02", "2031-03-02", "2031-03-02"] as const;
const SELECTION = { dateFrom: "2031-03-01", dateTo: "2031-03-31" } as const;

let db: TestDatabase;
let ids: TestIds;

const cleanup = async () => {
  await db
    .delete(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, ids.wsA2),
        inArray(timeEntries.dateWorked, [...DAYS, "2031-03-03"]),
      ),
    );
  await db
    .delete(auditLogs)
    .where(
      and(
        eq(auditLogs.resourceId, ids.wsA2),
        eq(auditLogs.action, AUDIT_ACTION.DOWNLOAD),
      ),
    );
};

beforeAll(async () => {
  const fixture = await getRlsFixture();
  db = fixture.testDb;
  ids = fixture.ids;
  await db
    .update(authUser)
    .set({ emailVerified: true })
    .where(eq(authUser.id, ids.userAdmin));
  await db
    .insert(featureEnrolments)
    .values({
      organizationId: ids.orgA,
      userId: ids.userAdmin,
      featureId: "time-billing",
    })
    .onConflictDoNothing();
});
beforeEach(cleanup);
afterAll(async () => {
  try {
    await cleanup();
  } finally {
    await releaseRlsFixture();
  }
});

const entry = (dateWorked: string, narrative: string) => ({
  id: createSafeId<"timeEntry">(),
  organizationId: ids.orgA,
  workspaceId: ids.wsA2,
  userId: ids.userAdmin,
  dateWorked,
  timezoneId: "UTC",
  durationMinutes: 60,
  billedMinutes: 60,
  rateAtEntry: RATE,
  currency: "USD",
  narrative,
  status: "approved" as const,
});

/** `count` entries over two days, inserted by the server in one statement. */
const seedMany = async (count: number) => {
  const template = entry("2031-03-01", "");
  await db.insert(timeEntries).values(template);
  await db.execute(sql`
    INSERT INTO time_entries
    SELECT (jsonb_populate_record(
      t, jsonb_build_object(
        'id', gen_random_uuid(),
        'date_worked', CASE WHEN n % 2 = 0 THEN '2031-03-01' ELSE '2031-03-02' END,
        'narrative', 'Entry ' || n || '.'
      )
    )).*
    FROM time_entries t, generate_series(1, ${count}::int) n
    WHERE t.id = ${template.id}
  `);
  await db.delete(timeEntries).where(eq(timeEntries.id, template.id));
};

const safeDb = () => createSafeDb(db, [ids.wsA2], ids.orgA, ids.userAdmin);

const props = (
  limits?: TimeEntryExportHandlerProps["limits"],
): TimeEntryExportHandlerProps => ({
  safeDb: asTestRaw<TimeEntryExportHandlerProps["safeDb"]>(safeDb()),
  organizationId: ids.orgA,
  workspaceId: ids.wsA2,
  query: SELECTION,
  ...(limits === undefined ? {} : { limits }),
});

type ExportOverrides = {
  carryTextFile?: CarryTextFile;
  audit?: AuditRecorder;
};

const context = (overrides: ExportOverrides = {}) => ({
  query: SELECTION,
  workspaceId: ids.wsA2,
  user: { id: ids.userAdmin },
  session: { activeOrganizationId: ids.orgA },
  memberRole: sessionMemberRole("owner"),
  safeDb: safeDb(),
  scopedDb: NO_DB,
  featureAccessSnapshot: enrolledTimeBillingSnapshot({
    organizationId: ids.orgA,
    userId: ids.userAdmin,
  }),
  audit: createAuditRecorder({
    organizationId: ids.orgA,
    workspaceId: ids.wsA2,
    userId: ids.userAdmin,
    request: new Request("https://example.test/time-entries/export"),
    server: null,
  }),
  ...overrides,
});

const recordedCounts = async () =>
  (
    await db
      .select({ metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.resourceId, ids.wsA2),
          eq(auditLogs.action, AUDIT_ACTION.DOWNLOAD),
        ),
      )
  ).map(({ metadata }) => metadata);

const ledesLines = (text: string) => text.split("\n").slice(2);
const narrativesIn = (text: string) =>
  [...text.matchAll(/Entry \d+\./gu)].map(([match]) => match);

/** Every export that reads in pages, by its route file. */
const PAGED_EXPORTS = {
  "apps/api/src/handlers/time-entries/csv/export.ts": exportCsvHandler,
  "apps/api/src/handlers/time-entries/ledes/export.ts": exportLedesHandler,
  "apps/api/src/handlers/time-entries/pdf/export.ts": exportPdfHandler,
};

const bodyText = (body: string | Uint8Array) =>
  typeof body === "string" ? body : new TextDecoder().decode(body);

test("the exports checked across page borders are all exports that read in pages", () => {
  const root = path.resolve(import.meta.dir, "../../../../..");
  const read = (file: string) => {
    const absolute = path.join(root, file);
    return existsSync(absolute) ? readFileSync(absolute, "utf-8") : undefined;
  };
  const files = [
    ...new Bun.Glob("apps/api/src/handlers/**/*.ts").scanSync({ cwd: root }),
  ].filter((file) => !file.endsWith(".test.ts"));

  expect(pagedExportRoutes({ files, read })).toEqual(
    Object.keys(PAGED_EXPORTS),
  );
});

test("every format carries each entry once across page borders inside one day", async () => {
  const seeded = [...DAYS, ...DAYS, "2031-03-03"].map((day, index) =>
    entry(day, `Entry ${String(index)}.`),
  );
  await db.insert(timeEntries).values(seeded);
  const expected = seeded
    .toSorted((a, b) =>
      `${a.dateWorked}${a.id}` < `${b.dateWorked}${b.id}` ? -1 : 1,
    )
    .map(({ narrative }) => narrative);

  for (const pageRows of [1, 2, 4, seeded.length, seeded.length + 1]) {
    const limits = { pageRows, maxRows: seeded.length };
    for (const run of Object.values(PAGED_EXPORTS)) {
      const { body, entryCount } = (await run(props(limits))).unwrap();
      expect(narrativesIn(bodyText(body))).toEqual(expected);
      expect(entryCount).toBe(seeded.length);
    }
    const ledes = (await exportLedesHandler(props(limits))).unwrap();
    const pdf = (await exportPdfHandler(props(limits))).unwrap();
    const pdfText = bodyText(pdf.body);
    expect(pdfText).toContain("Entries: 9");
    expect(pdfText).toContain("Total Amount: USD 90.00");
    for (const line of ledesLines(ledes.body)) {
      expect(line.split("|").slice(4, 7)).toEqual([
        "90.00",
        "20310301",
        "20310303",
      ]);
    }
  }
});

test("the endpoints deliver more entries than the row limit of other exports, and record the true count", async () => {
  const count =
    Math.max(LIMITS.exportRowLimit, LIMITS.timeEntryExportPageRows) + 1;
  await seedMany(count);

  const csv = await exportCsv.handler(
    createTestHandlerContext<Parameters<typeof exportCsv.handler>[0]>(
      context(),
    ),
  );
  if (typeof csv !== "string") {
    panic("Expected the CSV text");
  }
  expect(csv.split("\n")).toHaveLength(count + 1);
  expect(new Set(narrativesIn(csv)).size).toBe(count);

  const ledes = await exportLedes.handler(
    createTestHandlerContext<Parameters<typeof exportLedes.handler>[0]>(
      context(),
    ),
  );
  if (typeof ledes !== "string") {
    panic("Expected the LEDES text");
  }
  expect(new Set(narrativesIn(ledes)).size).toBe(count);
  expect(ledesLines(ledes)).toHaveLength(count);
  expect(ledesLines(ledes).at(0)?.split("|").at(4)).toBe(
    `${String(count * 10)}.00`,
  );

  const pdfContext =
    createTestHandlerContext<Parameters<typeof exportPdf.handler>[0]>(
      context(),
    );
  const pdf = toResponse(
    await exportPdf.handler(pdfContext),
    pdfContext.set,
    exportPdf.config.responseMediaType,
  );
  expect(pdf.status).toBe(200);
  expect(pdf.headers.get("content-type")).toBe(
    exportPdf.config.transport.response.mediaTypes[0],
  );
  const pdfText = await pdf.text();
  expect(pdfText.startsWith("%PDF-")).toBe(true);
  expect(pdfText).toContain(`Entries: ${String(count)}`);
  expect(new Set(narrativesIn(pdfText)).size).toBe(count);

  const recorded = await recordedCounts();
  expect(recorded).toHaveLength(3);
  for (const format of ["csv", "ledes", "pdf"]) {
    expect(recorded).toContainEqual(
      expect.objectContaining({ format, rowCount: count }),
    );
  }
});

test("an export waits for the process's file budget before it reads", async () => {
  await db.insert(timeEntries).values(entry(DAYS[0], "Entry 0."));
  const release = await DOCUMENT_BYTES_ADMISSION.acquire(
    LIMITS.documentBytesInFlight,
    LIMITS.documentBytesAdmissionWaitMs,
  );
  if (release === null) {
    panic("Expected the whole budget");
  }
  let settled = false;
  const pending = (async () => {
    const answer = await exportCsv.handler(
      createTestHandlerContext<Parameters<typeof exportCsv.handler>[0]>(
        context(),
      ),
    );
    settled = true;
    return answer;
  })();
  try {
    expect(await recordedCounts()).toEqual([]);
    expect(settled).toBe(false);
  } finally {
    release();
  }
  expect(await pending).toContain("Entry 0.");
  expect(DOCUMENT_BYTES_ADMISSION.inUseBytes()).toBe(0);
  expect(await recordedCounts()).toHaveLength(1);
});

test("a caller that takes the text as a file receives all of it, recorded once the file exists", async () => {
  await db
    .insert(timeEntries)
    .values(DAYS.map((day, index) => entry(day, `Entry ${String(index)}.`)));
  const link = {
    fileName: "time-entries.csv",
    contentType: "text/csv",
    sizeBytes: 1,
    sha256: "a".repeat(64),
    downloadUrl: "https://files.example.test/file",
    expiresAt: "2099-01-01T00:00:00.000Z",
  };
  const carried: TextFile[] = [];
  const recordedWhenCarried: number[] = [];
  const carryTextFile: CarryTextFile = async (file) => {
    carried.push(file);
    recordedWhenCarried.push((await recordedCounts()).length);
    return Result.ok(link);
  };
  const csv = async (overrides: ExportOverrides) =>
    await exportCsv.handler(
      createTestHandlerContext<Parameters<typeof exportCsv.handler>[0]>(
        context(overrides),
      ),
    );

  const text = await csv({});
  expect(await recordedCounts()).toHaveLength(1);
  expect(await csv({ carryTextFile })).toEqual(link);
  expect(carried.map((file) => file.text)).toEqual([String(text)]);
  expect(carried.at(0)).toMatchObject({
    workspaceId: ids.wsA2,
    rights: {
      permissions: exportCsv.config.permissions,
      featureId: "time-billing",
      scopes: ["stella:read"],
    },
  });
  expect(recordedWhenCarried).toEqual([1]);
  expect(await recordedCounts()).toHaveLength(2);

  expect(
    await csv({
      carryTextFile: async () =>
        await Promise.resolve(
          Result.err(
            new HandlerError({
              status: 429,
              code: "rate_limited",
              message: "Full",
            }),
          ),
        ),
    }),
  ).toMatchObject({ code: 429 });
  expect(await recordedCounts()).toHaveLength(2);

  const unrecorded = await csv({
    carryTextFile,
    audit: async () => await Promise.reject(new TypeError("not recorded")),
  });
  expect(unrecorded).toMatchObject({ code: 500 });
  expect(JSON.stringify(unrecorded)).not.toContain(link.downloadUrl);
  expect(await recordedCounts()).toHaveLength(2);
});

test("a selection above what a matter holds is refused, never shortened", async () => {
  await db
    .insert(timeEntries)
    .values(DAYS.map((day, index) => entry(day, `Entry ${String(index)}.`)));

  for (const run of Object.values(PAGED_EXPORTS)) {
    const result = await run(props({ pageRows: 2, maxRows: DAYS.length - 1 }));
    const error = result.isErr() ? result.error : panic("Expected a refusal");
    expect(error).toBeInstanceOf(HandlerError);
    expect(error).toMatchObject({ status: 413, code: "too_many_entries" });
  }
  expect(await recordedCounts()).toEqual([]);
});

test("a page that fails fails the read, and a read without a snapshot is refused", async () => {
  await db
    .insert(timeEntries)
    .values(DAYS.map((day, index) => entry(day, `Entry ${String(index)}.`)));
  let pages = 0;
  const pageAfter = (_last: { id: string } | null) => ({
    limit: async (limit: number) => {
      pages += 1;
      return pages === 1
        ? Array.from({ length: limit }, (_, index) => ({ id: String(index) }))
        : panic("The second page failed");
    },
  });

  const failed = await readInSnapshot(
    safeDb(),
    async (tx) =>
      await readAllPages({ tx, pageRows: 2, maxRows: 10, pageAfter }),
  );
  expect(failed.isErr()).toBe(true);
  expect(pages).toBe(2);

  pages = 0;
  const unsafe = await safeDb()(
    async (tx) =>
      await readAllPages({ tx, pageRows: 2, maxRows: 10, pageAfter }),
  );
  expect(unsafe.isErr()).toBe(true);
  expect(pages).toBe(0);
});
