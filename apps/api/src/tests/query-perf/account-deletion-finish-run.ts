import { inArray, like, sql } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/node";

import { organization, user } from "@/api/db/auth-schema";
import { accountDeletionRemainders, aiMemories } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { escapeLike } from "@/api/lib/escape-like";
import { finishAccountDeletions } from "@/api/lib/scheduler/tasks/account-deletion-finish";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const ORGANIZATION_ID = toSafeId<"organization">(
  "01990000-00d4-7000-8000-000000000001",
);
const ACCOUNT_PREFIX = "account-deletion-measurement-";
const NOW = new Date("2026-12-27T00:00:00Z");
/** Accounts the run looks at: its whole batch, least recently checked. */
const DUE_ACCOUNTS = 20;
const INSERT_CHUNK = 1000;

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

const seedRemainders = async (db: GatedTestDb, history: number) => {
  const accounts = db
    .select({ id: user.id })
    .from(user)
    .where(like(user.id, `${escapeLike(ACCOUNT_PREFIX)}%`));
  await db.delete(aiMemories).where(inArray(aiMemories.userId, accounts));
  await db
    .delete(accountDeletionRemainders)
    .where(inArray(accountDeletionRemainders.userId, accounts));
  await db.delete(user).where(like(user.id, `${escapeLike(ACCOUNT_PREFIX)}%`));
  await insertRemainders(db, {
    checkedAt: new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
    from: 0,
    to: DUE_ACCOUNTS,
  });
  await insertRemainders(db, {
    checkedAt: new Date(NOW.getTime() - 60 * 1000),
    from: DUE_ACCOUNTS,
    to: DUE_ACCOUNTS + history,
  });
  await db.execute(sql`ANALYZE account_deletion_remainders`);
  // The bulk insert leaves its entries in the source index's pending list,
  // which every lookup would walk; vacuum moves them into the index.
  await db.execute(sql`VACUUM ANALYZE ai_memories`);
};

/**
 * The sweep's full batch (20 deleted accounts, each with one record no hold
 * retains), measured with 1,000 and 10,000 accounts checked more recently.
 */
export const measureAccountDeletionFinishHistory = async (
  openClient: GatedTestClientScope["openClient"],
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  await db
    .insert(organization)
    .values({
      createdAt: NOW,
      id: ORGANIZATION_ID,
      name: "Account deletion measurement",
      slug: "account-deletion-measurement",
    })
    .onConflictDoNothing();
  const measurements = [];
  for (const history of [1000, 10_000]) {
    // db-await-in-loop: each history size is seeded on its own before its run is measured.
    await seedRemainders(db, history);
    // db-await-in-loop: one measured sweep per independently seeded history size.
    measurements.push({
      history,
      ...(await measureScheduledTaskReplay({
        openClient,
        label: "account deletion finish",
        task: finishAccountDeletions,
        now: NOW,
      })),
    });
  }
  return measurements;
};
