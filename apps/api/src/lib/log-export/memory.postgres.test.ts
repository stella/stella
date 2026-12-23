import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { Temporal } from "@stll/time";

import { auditLogs } from "@/api/db/schema";
import { createExportAuditLogs } from "@/api/handlers/audit-logs/export";
import countAuditLogs from "@/api/handlers/audit-logs/export-count";
import countActivity from "@/api/handlers/workspaces/count-overview-activity";
import { createExportOverviewActivity } from "@/api/handlers/workspaces/export-overview-activity";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { LogExportDependencies } from "@/api/lib/log-export/deliver";
import { createMultipartSink } from "@/api/lib/s3/multipart-sink";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { seedTimeEntryReportScaling } from "@/api/tests/read-scaling/time-entry-report";

const SIZES = [1000, 10_000, 100_000];
const SAMPLE_MS = 20;
const MIB = 1024 * 1024;

type Counted = { rowCount: number; cursor: string };
type Part = { rowCount: number; nextCursor: string | null };

/** The real part buffering; the parts themselves are dropped. */
const createDiscardingStorage = () => {
  let bytes = 0;
  const dependencies: LogExportDependencies = {
    openUpload: ({ partBytes }) =>
      createMultipartSink({
        partBytes,
        start: async () => await Promise.resolve("upload"),
        sendPart: async ({ data }) => {
          bytes += data.byteLength;
          return await Promise.resolve("etag");
        },
        complete: async () => await Promise.resolve(),
        putEmpty: async () => await Promise.resolve(),
      }),
    signDownload: async (key) =>
      await Promise.resolve({
        url: key,
        expiresAt: Temporal.Instant.fromEpochMilliseconds(0),
      }),
    withTurn: async ({ run }) =>
      Result.ok(await run(new AbortController().signal)),
  };
  return { dependencies, storedBytes: () => bytes };
};

const measure = async (run: () => Promise<number>) => {
  Bun.gc(true);
  const before = process.memoryUsage();
  let peakRss = before.rss;
  let peakHeap = before.heapUsed;
  // oxlint-disable-next-line no-real-timers-in-tests/no-real-timers-in-tests -- the measurement is of real time and memory
  const sampler = setInterval(() => {
    const now = process.memoryUsage();
    peakRss = Math.max(peakRss, now.rss);
    peakHeap = Math.max(peakHeap, now.heapUsed);
  }, SAMPLE_MS);
  // oxlint-disable-next-line no-ambient-time-in-tests/no-ambient-time-in-tests -- the measurement is of real time and memory
  const startedAt = performance.now();
  try {
    const files = await run();
    return {
      files,
      // oxlint-disable-next-line no-ambient-time-in-tests/no-ambient-time-in-tests -- the measurement is of real time and memory
      seconds: ((performance.now() - startedAt) / 1000).toFixed(1),
      rssGrowthMiB: Math.round((peakRss - before.rss) / MIB),
      heapGrowthMiB: Math.round((peakHeap - before.heapUsed) / MIB),
    };
  } finally {
    clearInterval(sampler);
  }
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "memory of a log export",
  () => {
    test("audit log and matter activity by number of rows", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient({ max: 1 });
          const fixture = await seedTimeEntryReportScaling(db, 1);
          const { organizationId, userId, workspaceId } = fixture;
          const context = {
            ...fixture.context,
            session: { activeOrganizationId: organizationId, id: "session" },
            audit: auditRecorderDouble(),
            workspaceId,
          };
          const exportAll = async (kind: "audit" | "activity") => {
            const storage = createDiscardingStorage();
            const auditExport = createExportAuditLogs(storage.dependencies);
            const activityExport = createExportOverviewActivity(
              storage.dependencies,
            );
            const counted = asTestRaw<Counted>(
              kind === "audit"
                ? await countAuditLogs.handler(
                    createTestHandlerContext<
                      Parameters<typeof countAuditLogs.handler>[0]
                    >({
                      ...context,
                      route:
                        "/v1/audit-logs/export/count" satisfies ApiRoutePath,
                      query: {},
                    }),
                  )
                : await countActivity.handler(
                    createTestHandlerContext<
                      Parameters<typeof countActivity.handler>[0]
                    >({
                      ...context,
                      route:
                        "/v1/workspaces/:workspaceId/overview/activity/export/count" satisfies ApiRoutePath,
                      query: {},
                    }),
                  ),
            );
            let rows = 0;
            const result = await measure(async () => {
              let cursor: string | null = counted.cursor;
              let part = 0;
              while (cursor !== null) {
                part += 1;
                const answer: Part = asTestRaw<Part>(
                  kind === "audit"
                    ? await auditExport.handler(
                        createTestHandlerContext<
                          Parameters<(typeof auditExport)["handler"]>[0]
                        >({
                          ...context,
                          route: "/v1/audit-logs/export" satisfies ApiRoutePath,
                          query: { cursor, part },
                        }),
                      )
                    : await activityExport.handler(
                        createTestHandlerContext<
                          Parameters<(typeof activityExport)["handler"]>[0]
                        >({
                          ...context,
                          route:
                            "/v1/workspaces/:workspaceId/overview/activity/export" satisfies ApiRoutePath,
                          query: { cursor, part, format: "csv" },
                        }),
                      ),
                );
                rows += answer.rowCount;
                cursor = answer.nextCursor;
              }
              return part;
            });
            expect(rows).toBe(counted.rowCount);
            return {
              kind,
              rows,
              ...result,
              storedBytes: storage.storedBytes(),
            };
          };

          try {
            let seeded = 0;
            for (const size of SIZES) {
              // db-await-in-loop: each size is measured after the one before
              await db.execute(sql`
                INSERT INTO ${auditLogs} (
                  id, organization_id, workspace_id, user_id, action,
                  resource_type, resource_id, changes, performer_type,
                  activity_category, created_at
                )
                SELECT gen_random_uuid(), ${organizationId}, ${workspaceId},
                  ${userId}, 'update', 'entity', gen_random_uuid()::text,
                  jsonb_build_object('name', jsonb_build_object(
                    'old', repeat('a', 200), 'new', repeat('b', 200))),
                  'user', 'documents',
                  now() - n * interval '1 second'
                FROM generate_series(${seeded + 1}::int, ${size}::int) AS n
              `);
              seeded = size;
              await db.execute(sql`ANALYZE ${auditLogs}`);
              for (const kind of ["audit", "activity"] as const) {
                const line = await exportAll(kind);
                expect(line.rows).toBeGreaterThanOrEqual(size);
                process.stdout.write(
                  `log-export-memory ${JSON.stringify(line)}\n`,
                );
              }
            }
          } finally {
            await db
              .delete(auditLogs)
              .where(eq(auditLogs.organizationId, organizationId));
            await fixture.cleanup();
          }
        },
      );
    }, 900_000); // timeout: seeds 100,000 entries and exports them twice per size
  },
);
