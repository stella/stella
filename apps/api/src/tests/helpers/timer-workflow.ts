import { and, eq } from "drizzle-orm";

import { timeEntries, timeTimers } from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";

const seedTimers = async ({
  db,
  context,
  organizationId,
  workspaceId,
  userId,
  scopedRead,
  readEvents,
}: BillingWorkflow) => {
  const timerId = createSafeId<"timeTimer">();
  const neighborId = createSafeId<"timeTimer">();
  const peerId = createSafeId<"timeTimer">();
  const peer = context("DELETE", "member", { personalId: peerId });
  const startedAt = new Date("2026-01-02T09:00:00Z");
  const paused = {
    workspaceId,
    userId,
    state: "paused",
    startedAt,
    createdAt: startedAt,
    updatedAt: startedAt,
    description: "Review draft terms",
    accumulatedSeconds: 240,
    lastResumedAt: null,
    legacyTimeEntryId: null,
  } as const;
  const running = {
    workspaceId,
    userId: peer.user.id,
    state: "running",
    startedAt,
    createdAt: startedAt,
    updatedAt: startedAt,
    description: "Review draft terms",
    accumulatedSeconds: 120,
    lastResumedAt: new Date("2026-01-02T09:10:00Z"),
    legacyTimeEntryId: null,
  } as const;
  // Timer writes are restricted to the current timekeeper, even during setup.
  await scopedRead(async (tx) => {
    await tx.insert(timeTimers).values([
      { organizationId, id: timerId, ...paused },
      { organizationId, id: neighborId, ...paused },
    ]);
  });
  await peer.scopedDb(async (tx) => {
    await tx
      .insert(timeTimers)
      .values({ organizationId, id: peerId, ...running });
  });
  const entry = {
    id: createSafeId<"timeEntry">(),
    workspaceId,
    userId,
    durationMinutes: 30,
    narrative: "Lease review",
    billedMinutes: 30,
    billable: true,
  };
  await db.insert(timeEntries).values({
    ...entry,
    organizationId,
    dateWorked: "2026-01-02",
    timezoneId: "UTC",
    rateAtEntry: cents(12_000),
    currency: "USD",
  });

  // Read through each timekeeper's own scope. An owner's administrative
  // view sees other running timers but would miss one paused by mistake.
  const timers = async (read: typeof scopedRead, owner: SafeId<"user">) =>
    await read(async (tx) => {
      const rows = await tx
        .select({
          id: timeTimers.id,
          userId: timeTimers.userId,
          workspaceId: timeTimers.workspaceId,
          state: timeTimers.state,
          startedAt: timeTimers.startedAt,
          createdAt: timeTimers.createdAt,
          updatedAt: timeTimers.updatedAt,
          description: timeTimers.description,
          accumulatedSeconds: timeTimers.accumulatedSeconds,
          lastResumedAt: timeTimers.lastResumedAt,
          legacyTimeEntryId: timeTimers.legacyTimeEntryId,
        })
        .from(timeTimers)
        .where(
          and(
            eq(timeTimers.organizationId, organizationId),
            eq(timeTimers.userId, owner),
          ),
        );
      return Object.fromEntries(rows.map(({ id, ...timer }) => [id, timer]));
    });
  const read = async () => ({
    own: await timers(scopedRead, userId),
    other: await timers(peer.scopedDb, peer.user.id),
    entries: await scopedRead(
      async (tx) =>
        await tx
          .select({
            id: timeEntries.id,
            workspaceId: timeEntries.workspaceId,
            userId: timeEntries.userId,
            durationMinutes: timeEntries.durationMinutes,
            narrative: timeEntries.narrative,
            billedMinutes: timeEntries.billedMinutes,
            billable: timeEntries.billable,
          })
          .from(timeEntries)
          .where(eq(timeEntries.organizationId, organizationId)),
    ),
    events: await scopedRead(readEvents),
  });
  // Row order is the database's own; writes that add or touch several rows
  // compare by id.
  const readById = async () => {
    const { entries, events, ...timerRows } = await read();
    return {
      ...timerRows,
      entries: Object.fromEntries(entries.map(({ id, ...row }) => [id, row])),
      events: Object.fromEntries(
        events.map(({ resourceId, ...event }) => [resourceId, event]),
      ),
    };
  };
  /** Set one of the owner's timers running, as a resume before the test did. */
  const runOwn = async (id: SafeId<"timeTimer">) => {
    const own = {
      ...paused,
      state: "running",
      lastResumedAt: new Date("2026-01-02T09:10:00Z"),
    } as const;
    await scopedRead(async (tx) => {
      await tx
        .update(timeTimers)
        .set({ state: own.state, lastResumedAt: own.lastResumedAt })
        .where(
          and(
            eq(timeTimers.id, id),
            eq(timeTimers.organizationId, organizationId),
          ),
        );
    });
    return own;
  };
  return {
    db,
    organizationId,
    workspaceId,
    context,
    readById,
    runOwn,
    peerUserId: peer.user.id,
    userId,
    timerId,
    neighborId,
    peerId,
    paused,
    running,
    entry,
    read,
  };
};
export const withTimerWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedTimers>>) => Promise<void>,
) =>
  await withBillingWorkflow(
    databaseUrl,
    "time-timers",
    async (fixture) => await run(await seedTimers(fixture)),
  );
