import { panic } from "better-result";
import { expect, test } from "bun:test";

import { organization } from "@/api/db/auth-schema";
import { workspaces } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { withQueryPerfFixture } from "@/api/tests/query-perf/fixture";
import { measureOwedWorkRunHistory } from "@/api/tests/query-perf/owed-work-run";
import { measureSharepointSyncPollHistory } from "@/api/tests/query-perf/sharepoint-sync-poll-run";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const LEFT = Array.from({ length: 50 }, (_unused, index) => {
  const suffix = String(index).padStart(12, "0");
  return {
    id: toSafeId<"organization">(`01990000-00f6-7000-8000-${suffix}`),
    workspaceId: toSafeId<"workspace">(`01990000-00f7-7000-8000-${suffix}`),
  };
});

type Before = (
  db: GatedTestDb,
  openClient: GatedTestClientScope["openClient"],
) => Promise<unknown>;

/** The poll's figures in a new database, after `before` has run there. */
const pollAfter = async (label: string, before: Before) =>
  await withQueryPerfFixture({
    databaseUrl:
      process.env["STELLA_POSTGRES_TEST_TEMPLATE_URL"] ??
      process.env["DATABASE_URL"] ??
      panic("Missing PostgreSQL test URL"),
    profileId: "corpus",
    run: async (db, _deadline, openClient) => {
      await before(db, openClient);
      const seen = (await measureSharepointSyncPollHistory(openClient)).map(
        (run) => ({
          history: run.history,
          read: run.readMetrics.sharedBlocks,
          write: run.writeMetrics.sharedBlocks,
          discarded: run.discardedRows,
          statements: run.statements,
          writtenRows: run.writtenRows,
        }),
      );
      process.stdout.write(`POLL ${label} ${JSON.stringify(seen)}\n`);
      return seen;
    },
  });

const leaveOrganizations = async (db: GatedTestDb) => {
  await db.insert(organization).values(
    LEFT.map(({ id }) => ({
      createdAt: new Date("2026-12-24T00:00:00Z"),
      id,
      name: "Left behind",
      slug: id,
    })),
  );
};

const leaveMatters = async (db: GatedTestDb) => {
  await leaveOrganizations(db);
  await db.insert(workspaces).values(
    LEFT.map(({ id, workspaceId }) => ({
      id: workspaceId,
      organizationId: id,
      name: "Left behind",
      reference: workspaceId,
    })),
  );
};

// timeout: clones five databases and measures the poll in each.
test.skipIf(!enabled)(
  "the owed work measurement leaves the poll's reads alone (postgres)",
  async () => {
    const alone = await pollAfter("alone", async () => await Promise.resolve());
    await pollAfter("beside 50 organizations", leaveOrganizations);
    await pollAfter("beside 50 organizations and matters", leaveMatters);
    await pollAfter("after 50 were removed", async (db) => {
      await leaveMatters(db);
      await deleteOrganizationsForTest(
        db,
        LEFT.map(({ id }) => id),
      );
    });
    const after = await pollAfter(
      "after owed work",
      async () => await measureOwedWorkRunHistory(),
    );
    expect(after).toEqual(alone);
  },
  400_000,
);
