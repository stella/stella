import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { member, user } from "@/api/db/auth-schema";
import { auditLogs, workspaceMembers, workspaces } from "@/api/db/schema";
import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { createExportAuditLogs } from "@/api/handlers/audit-logs/export";
import countAuditLogs from "@/api/handlers/audit-logs/export-count";
import countActivity from "@/api/handlers/workspaces/count-overview-activity";
import { createExportOverviewActivity } from "@/api/handlers/workspaces/export-overview-activity";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { LIMITS } from "@/api/lib/limits";
import type { LogExportDependencies } from "@/api/lib/log-export/deliver";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { createLogExportStorage } from "@/api/tests/helpers/log-export-storage";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { seedTimeEntryReportScaling } from "@/api/tests/read-scaling/time-entry-report";
import type { TimeEntryReportFixture } from "@/api/tests/read-scaling/time-entry-report";

const PAGE_ROWS = LIMITS.logExportPageRows;
/** Entries of one instant: more than a page, so instants straddle borders. */
const ROWS_PER_INSTANT = PAGE_ROWS + PAGE_ROWS / 2;
const ROWS = 4 * PAGE_ROWS + PAGE_ROWS / 2;
const PAGES_PER_PART = 2;
const PARTS = 3;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;

type Kind = "audit" | "activity";
type Counted = { rowCount: number; cursor: string };
type Part = { rowCount: number; nextCursor: string | null };

const seedEntries = async (
  db: GatedTestDb,
  { organizationId, userId, workspaceId }: TimeEntryReportFixture,
) => {
  await db.execute(sql`
    INSERT INTO ${auditLogs} (
      id, organization_id, workspace_id, user_id, action, resource_type,
      resource_id, changes, performer_type, activity_category, created_at
    )
    SELECT gen_random_uuid(), ${organizationId}, ${workspaceId}, ${userId},
      'update', 'entity', gen_random_uuid()::text, '{}'::jsonb, 'user',
      'documents',
      now() - interval '1 hour'
        - ((n - 1) / ${ROWS_PER_INSTANT}::int) * interval '1 microsecond'
    FROM generate_series(1, ${ROWS}::int) AS n
  `);
  return await db
    .select({ id: auditLogs.id, resourceId: auditLogs.resourceId })
    .from(auditLogs)
    .where(eq(auditLogs.organizationId, organizationId))
    .limit(ROWS + 1);
};

/** An organization keeps an owner, so one leaves only beside another. */
const addSecondOwner = async (
  db: GatedTestDb,
  organizationId: TimeEntryReportFixture["organizationId"],
) => {
  const userId = mintAuthProviderId<"user">();
  await db.insert(user).values({
    id: userId,
    name: "Second owner",
    email: `${userId}@example.test`,
    emailVerified: true,
  });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "owner",
    createdAt: new Date("2020-01-01"),
  });
  return userId;
};

/** The clock closes a part after `PAGES_PER_PART` pages. */
const createPartClock = () => {
  let now = 0;
  return () => {
    const answer = now;
    now += LIMITS.logExportReadBudgetMs / PAGES_PER_PART;
    return answer;
  };
};

const createExports = (
  { context, organizationId, userId, workspaceId, db }: TimeEntryReportFixture,
  dependencies: LogExportDependencies,
  signal?: AbortSignal,
) => {
  const shared = {
    ...context,
    ...(signal === undefined
      ? {}
      : { request: new Request(context.request.url, { signal }) }),
    audit: auditRecorderDouble(),
    session: { activeOrganizationId: organizationId, id: "session" },
    workspaceId,
  };
  // A request of the organization's log names no matter in its transactions.
  const ofOrganization = {
    ...shared,
    safeDb: createMembershipSafeDb(markRlsDatabase(db), {
      organizationId,
      userId,
      serverValidatedWorkspaceIds: [],
    }),
  };
  const auditExport = createExportAuditLogs(dependencies);
  const activityExport = createExportOverviewActivity(dependencies);
  return {
    count: async (kind: Kind) =>
      asTestRaw<Counted>(
        kind === "audit"
          ? await countAuditLogs.handler(
              createTestHandlerContext<
                Parameters<typeof countAuditLogs.handler>[0]
              >({
                ...ofOrganization,
                route: "/v1/audit-logs/export/count" satisfies ApiRoutePath,
                query: {},
              }),
            )
          : await countActivity.handler(
              createTestHandlerContext<
                Parameters<typeof countActivity.handler>[0]
              >({
                ...shared,
                route:
                  "/v1/workspaces/:workspaceId/overview/activity/export/count" satisfies ApiRoutePath,
                query: {},
              }),
            ),
      ),
    exportPart: async (kind: Kind, cursor: string, part: number) =>
      kind === "audit"
        ? await auditExport.handler(
            createTestHandlerContext<
              Parameters<(typeof auditExport)["handler"]>[0]
            >({
              ...ofOrganization,
              route: "/v1/audit-logs/export" satisfies ApiRoutePath,
              query: { cursor, part },
            }),
          )
        : await activityExport.handler(
            createTestHandlerContext<
              Parameters<(typeof activityExport)["handler"]>[0]
            >({
              ...shared,
              route:
                "/v1/workspaces/:workspaceId/overview/activity/export" satisfies ApiRoutePath,
              query: { cursor, part, format: "csv" },
            }),
          ),
  };
};

const withEntries = async (
  run: (options: {
    db: GatedTestDb;
    entries: Awaited<ReturnType<typeof seedEntries>>;
    fixture: TimeEntryReportFixture;
  }) => Promise<void>,
) =>
  await withGatedTestClients(
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const { db } = openClient({ max: 1 });
      const fixture = await seedTimeEntryReportScaling(db, 1);
      try {
        await run({ db, fixture, entries: await seedEntries(db, fixture) });
      } finally {
        await db
          .delete(auditLogs)
          .where(eq(auditLogs.organizationId, fixture.organizationId));
        await fixture.cleanup();
      }
    },
  );

/**
 * Storage that runs `change` once the first page was written. A change that
 * failed is no failure of the storage: `changed` hands it to the test.
 */
const createStorageChanging = (change: () => Promise<void>) => {
  const storage = createLogExportStorage();
  const openUpload =
    storage.dependencies.openUpload ?? panic("The storage opens uploads");
  let changing: Promise<void> | null = null;
  const dependencies: LogExportDependencies = {
    ...storage.dependencies,
    openUpload: (object) => {
      const upload = openUpload(object);
      let writes = 0;
      return {
        ...upload,
        write: async (chunk) => {
          await upload.write(chunk);
          writes += 1;
          // The first write is the head of the file.
          if (writes === 2) {
            changing = change();
            await Promise.allSettled([changing]);
          }
        },
      };
    },
  };
  return {
    dependencies,
    files: storage.files,
    changed: async () =>
      await (changing ?? panic("The export ended before its second write")),
  };
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "pages and parts of a log export",
  () => {
    test("entries of one instant are exported once across pages and parts", async () => {
      await withEntries(async ({ entries, fixture }) => {
        for (const kind of ["audit", "activity"] as const) {
          const storage = createLogExportStorage();
          const counting = createExports(fixture, storage.dependencies);
          const { rowCount, cursor: start } = await counting.count(kind);
          let cursor: string | null = start;
          let part = 0;
          let rows = 0;
          while (cursor !== null) {
            part += 1;
            const { exportPart } = createExports(fixture, {
              ...storage.dependencies,
              monotonic: createPartClock(),
            });
            const answer: Part = asTestRaw<Part>(
              await exportPart(kind, cursor, part),
            );
            rows += answer.rowCount;
            cursor = answer.nextCursor;
          }

          expect(part).toBe(PARTS);
          expect(rows).toBe(rowCount);
          expect(rowCount).toBe(entries.length);
          const expected = new Set(
            entries.map(({ id, resourceId }) =>
              kind === "audit" ? resourceId : id,
            ),
          );
          const exported = storage.files.flatMap(({ text }) =>
            (text.match(UUID) ?? []).filter((id) => expected.has(id)),
          );
          expect(exported).toHaveLength(expected.size);
          expect(new Set(exported)).toEqual(expected);
        }
      });
    });

    test("a person who leaves during a part gets no file of either log", async () => {
      await withEntries(async ({ db, fixture }) => {
        const { organizationId, userId, workspaceId } = fixture;
        const secondOwner = await addSecondOwner(db, organizationId);
        const ofPerson = and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
        );
        const [membership] = await db
          .select()
          .from(member)
          .where(ofPerson)
          .limit(1);
        if (membership === undefined) {
          return panic("The fixture has a member");
        }
        for (const kind of ["audit", "activity"] as const) {
          const { changed, dependencies, files } = createStorageChanging(
            async () => {
              await db.delete(member).where(ofPerson);
            },
          );
          const { count, exportPart } = createExports(fixture, dependencies);
          const { cursor } = await count(kind);
          const answer = await exportPart(kind, cursor, 1);
          await changed();
          expect(answer).toMatchObject({ code: 404 });
          expect(files).toEqual([]);
          // Leaving the organization also ended the matter membership.
          await db.insert(member).values(membership);
          await db.insert(workspaceMembers).values({ workspaceId, userId });
        }
        await db.delete(user).where(eq(user.id, secondOwner));
      });
    });

    test("a matter closed to the person during a part is not delivered", async () => {
      await withEntries(async ({ db, fixture }) => {
        const { clientId, userId, workspaceId } = fixture;
        for (const kind of ["audit", "activity"] as const) {
          const { changed, dependencies, files } = createStorageChanging(
            async () => {
              await db
                .delete(workspaceMembers)
                .where(eq(workspaceMembers.workspaceId, workspaceId));
              // Without a client the person's role alone does not reach it.
              await db
                .update(workspaces)
                .set({ clientId: null })
                .where(eq(workspaces.id, workspaceId));
            },
          );
          const { count, exportPart } = createExports(fixture, dependencies);
          const { cursor } = await count(kind);
          const answer = await exportPart(kind, cursor, 1);
          await changed();
          expect(answer).toMatchObject({ code: 404 });
          expect(files).toEqual([]);
          await db
            .update(workspaces)
            .set({ clientId })
            .where(eq(workspaces.id, workspaceId));
          await db.insert(workspaceMembers).values({ workspaceId, userId });
        }
      });
    });

    test("a request given up during a part answers as given up", async () => {
      await withEntries(async ({ fixture }) => {
        for (const kind of ["audit", "activity"] as const) {
          const controller = new AbortController();
          const { changed, dependencies, files } = createStorageChanging(
            async () => {
              controller.abort();
              await Promise.resolve();
            },
          );
          const { count, exportPart } = createExports(
            fixture,
            dependencies,
            controller.signal,
          );
          const { cursor } = await count(kind);
          const answer = await exportPart(kind, cursor, 1);
          await changed();
          expect(answer).toMatchObject({
            response: { code: "request_aborted" },
          });
          expect(files).toEqual([]);
        }
      });
    });
  },
);
