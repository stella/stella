import { panic } from "better-result";
import { inArray, sql } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/node";

import { organization, user } from "@/api/db/auth-schema";
import {
  accountDeletionRemainders,
  aiMemories,
  entities,
  entityVersions,
  fields,
  legalHolds,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { finishAccountDeletions } from "@/api/lib/scheduler/tasks/account-deletion-finish";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import {
  ACCOUNT_CONTENT_ROWS,
  personsWriter,
  writeAccountThread,
} from "@/api/tests/helpers/account-content-rows";
import type { AccountContentRow } from "@/api/tests/helpers/account-content-rows";

import { withQueryPerfFixture } from "./fixture";
import { measureScheduledTaskReplay } from "./scheduled-task-replay";

const ORGANIZATION_ID = toSafeId<"organization">(
  "01990000-00d4-7000-8000-000000000001",
);
const ACCOUNT_PREFIX = "account-deletion-measurement-";
const NOW = new Date("2026-12-27T00:00:00Z");
/** Accounts the run looks at: its whole batch, least recently checked. */
const DUE_ACCOUNTS = 20;
/** Of each account: its memory and its entry deleted, one audit record. */
const WRITTEN_ROWS = DUE_ACCOUNTS * 3;
const INSERT_CHUNK = 1000;
/** People who are not deleted, each with one row in every table the sweep reads. */
const COLLEAGUES = 500;
const RELEASED_AT = new Date("2026-06-01T00:00:00Z");

const accountId = (index: number): SafeId<"user"> =>
  toSafeId<"user">(`${ACCOUNT_PREFIX}${String(index).padStart(6, "0")}`);

/** Deleted accounts `from` to `to`, last checked at `checkedAt`, one memory each. */
const insertRemainders = async (
  db: GatedTestDb,
  { checkedAt, from, to }: { checkedAt: Date; from: number; to: number },
) => {
  for (let start = from; start < to; start += INSERT_CHUNK) {
    const accounts = Array.from(
      { length: Math.min(INSERT_CHUNK, to - start) },
      (_, offset) => accountId(start + offset),
    );
    // db-await-in-loop: seeds the accounts in bounded chunks before the measured run.
    await db.insert(user).values(
      accounts.map((id) => ({
        id,
        name: "Deleted account",
        email: `${id}@example.test`,
      })),
    );
    // db-await-in-loop: the same bounded chunk's memories, written while the accounts are active.
    await db.insert(aiMemories).values(
      accounts.map((userId) => ({
        organizationId: ORGANIZATION_ID,
        scope: "user" as const,
        userId,
        kind: "instruction" as const,
        content: "Use numbered paragraphs",
        source: "user" as const,
        dedupKey: sha256Hex(userId),
        createdBy: userId,
      })),
    );
    // db-await-in-loop: the same bounded chunk of accounts is deleted.
    await db
      .update(user)
      .set({ deletedAt: checkedAt })
      .where(inArray(user.id, accounts));
    // db-await-in-loop: the same bounded chunk's work list.
    await db.insert(accountDeletionRemainders).values(
      accounts.map((userId) => ({
        userId,
        organizationId: ORGANIZATION_ID,
        deletedAt: checkedAt,
        checkedAt,
      })),
    );
  }
};

const CONTENT_ROWS: readonly AccountContentRow[] =
  Object.values(ACCOUNT_CONTENT_ROWS);

/**
 * The content of the colleagues: the sweep's lookups search the indexes of
 * tables other people fill, as they do in an organization at work.
 */
const seedColleagues = async (db: GatedTestDb) => {
  const places = Array.from({ length: COLLEAGUES }, (_, index) => ({
    userId: toSafeId<"user">(`colleague-${String(index).padStart(6, "0")}`),
    organizationId: ORGANIZATION_ID,
    workspaceId: createSafeId<"workspace">(),
    entityId: createSafeId<"entity">(),
    propertyId: createSafeId<"property">(),
    versionId: createSafeId<"entityVersion">(),
    fieldId: createSafeId<"field">(),
  }));
  await db.insert(user).values(
    places.map(({ userId }) => ({
      id: userId,
      name: "Colleague",
      email: `${userId}@example.test`,
    })),
  );
  await db.insert(workspaces).values(
    places.map(({ workspaceId }) => ({
      id: workspaceId,
      organizationId: ORGANIZATION_ID,
      name: "Lease",
      reference: workspaceId,
    })),
  );
  await db.insert(entities).values(
    places.map(({ entityId, workspaceId }) => ({
      id: entityId,
      workspaceId,
      kind: "document" as const,
      name: "Lease",
    })),
  );
  await db.insert(entityVersions).values(
    places.map(({ entityId, versionId, workspaceId }) => ({
      id: versionId,
      workspaceId,
      entityId,
    })),
  );
  await db.insert(properties).values(
    places.map(({ propertyId, workspaceId }) => ({
      id: propertyId,
      workspaceId,
      name: "File",
      content: { version: 1 as const, type: "text" as const },
      tool: { version: 1 as const, type: "manual-input" as const },
      status: "fresh" as const,
    })),
  );
  await db.insert(fields).values(
    places.map(({ fieldId, propertyId, versionId, workspaceId }) => ({
      id: fieldId,
      workspaceId,
      propertyId,
      entityVersionId: versionId,
      content: { version: 1 as const, type: "text" as const, value: "Lease" },
    })),
  );
  await db.insert(legalHolds).values(
    places.map(({ userId, workspaceId }) => ({
      organizationId: ORGANIZATION_ID,
      scopeType: "matter" as const,
      workspaceId,
      placedBy: userId,
      placedAt: RELEASED_AT,
      reason: "Preserve the lease",
      releasedAt: RELEASED_AT,
      releasedBy: userId,
      releaseReason: "Settled",
    })),
  );
  // Beside the personal ones below: memories of a matter, which name both.
  await db.insert(aiMemories).values(
    places.map(({ userId, workspaceId }) => ({
      organizationId: ORGANIZATION_ID,
      scope: "workspace" as const,
      workspaceId,
      kind: "fact" as const,
      content: "The lease ends in June",
      source: "user" as const,
      dedupKey: sha256Hex(workspaceId),
      createdBy: userId,
    })),
  );
  for (const place of places) {
    // db-await-in-loop: fixture rows, one of each kind for one person.
    const runThreadId = await db.transaction(async (tx) => {
      const threadId = await writeAccountThread(tx, place);
      for (const { write, writtenBy } of CONTENT_ROWS) {
        if (writtenBy === "owner") {
          // db-await-in-loop: fixture rows, one of each kind for one person.
          await write(tx, { ...place, runThreadId: threadId });
        }
      }
      return threadId;
    });
    // db-await-in-loop: each person writes in their own scope.
    await personsWriter(
      db,
      place,
    )(async (tx) => {
      for (const { write, writtenBy } of CONTENT_ROWS) {
        if (writtenBy === "person") {
          // db-await-in-loop: fixture rows of one person.
          await write(tx, { ...place, runThreadId });
        }
      }
    });
  }
};

/** Work lists of accounts `from` to `to` that a run a minute ago checked. */
const seedCheckedRemainders = async (
  db: GatedTestDb,
  { from, to }: { from: number; to: number },
) => {
  await insertRemainders(db, {
    checkedAt: new Date(NOW.getTime() - 60 * 1000),
    from: DUE_ACCOUNTS + from,
    to: DUE_ACCOUNTS + to,
  });
  // The bulk inserts leave their entries in the pending lists of the source
  // indexes, which every lookup would walk; vacuum moves them into the index.
  await db.execute(sql`VACUUM ANALYZE`);
};

const measureHistory = async (
  db: GatedTestDb,
  openClient: GatedTestClientScope["openClient"],
) => {
  await db
    .insert(organization)
    .values({
      createdAt: NOW,
      id: ORGANIZATION_ID,
      name: "Account deletion measurement",
      slug: "account-deletion-measurement",
    })
    .onConflictDoNothing();
  await seedColleagues(db);
  await insertRemainders(db, {
    checkedAt: new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
    from: 0,
    to: DUE_ACCOUNTS,
  });
  const measurements = [];
  let seeded = 0;
  for (const history of [1000, 10_000]) {
    // db-await-in-loop: the larger history adds to the smaller one, whose run was rolled back.
    await seedCheckedRemainders(db, { from: seeded, to: history });
    seeded = history;
    // db-await-in-loop: one measured sweep per independently seeded history size.
    const measured = await measureScheduledTaskReplay({
      openClient,
      label: "account deletion finish",
      task: finishAccountDeletions,
      now: NOW,
    });
    if (measured.writtenRows !== WRITTEN_ROWS) {
      panic(
        `The measured run finishes ${String(DUE_ACCOUNTS)} accounts, ${String(WRITTEN_ROWS)} rows; it wrote ${String(measured.writtenRows)}`,
      );
    }
    measurements.push({ history, ...measured });
  }
  return measurements;
};

/**
 * The sweep's full batch (20 deleted accounts, each with one record no hold
 * retains), measured with 1,000 and 10,000 accounts checked more recently.
 *
 * It runs in a database of its own, whose tables it fills itself: the sweep
 * reads every table that can hold an account's content, so rows other jobs
 * seeded would count here, and its accounts in the user lookups of theirs.
 */
export const measureAccountDeletionFinishHistory = async () =>
  await withQueryPerfFixture({
    databaseUrl:
      process.env["DATABASE_URL"] ??
      panic("DATABASE_URL required for query perf"),
    profileId: "account_deletion",
    run: async (db, _deadline, openClient) =>
      await measureHistory(db, openClient),
  });
