import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { SIGNAL_KIND, SIGNAL_VIEW } from "@stll/api-contract/signals";
import { defaultConfig } from "@stll/db-load-gate/health";
import { dbClock } from "@stll/test-kit/db";

import { member } from "@/api/db/auth-schema";
import {
  agentSkillCitations,
  agentSkillLawJobs,
  agentSkillRevisions,
  agentSkills,
  legislationWorkChanges,
  signals,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { loadSkillLawNotices } from "@/api/handlers/chat/skill-law-notices";
import {
  insertSkillCitationRows,
  prepareSkillCitations,
  rewriteSkillCitations,
} from "@/api/lib/agent-skills/citations";
import { createSafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";
import { DECLARED_SCHEDULER_JOBS } from "@/api/lib/scheduler/jobs";
import { signalListConditions } from "@/api/lib/signals/read";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { takeLawSuggestions } from "@/api/tests/helpers/law-suggestions";
import { openOrganizationTab } from "@/api/tests/helpers/organization-announcements";
import { seedSkillLawHistory } from "@/api/tests/helpers/skill-law-history";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { seedSkillMonitorScaling } from "@/api/tests/read-scaling/skill-monitor";

import {
  processSkillLawChange,
  runLawWatchBatch,
  SKILL_LAW_WATCH_TASK,
  WORK_PAGE,
} from "./skill-law-watch";

const addCitingSkills = async (
  team: Awaited<ReturnType<typeof seedSkillMonitorScaling>>,
  size: number,
  prepared: Awaited<ReturnType<typeof prepareSkillCitations>>,
) => {
  const { body } = prepared;
  const { organizationId, userId } = team;
  const ids = Array.from({ length: size }, () => createSafeId<"agentSkill">());
  await team.scopedDb(async (tx) => {
    await tx.insert(agentSkills).values(
      ids.map((id, i) => ({
        id,
        userId,
        organizationId,
        body,
        scope: "team" as const,
        origin: "authored" as const,
        slug: `watch-${String(i)}`,
        name: `Watch ${String(i)}`,
        description: "Exercise",
        contentHash: "1".repeat(64),
      })),
    );
    // Each newly inserted skill has a single revision. Seed large queues in bulk.
    const revisions = await tx
      .select({
        skillId: agentSkillRevisions.skillId,
        revisionId: agentSkillRevisions.id,
      })
      .from(agentSkillRevisions)
      .where(
        and(
          eq(agentSkillRevisions.organizationId, organizationId),
          inArray(agentSkillRevisions.skillId, ids),
        ),
      )
      .limit(ids.length);
    expect(revisions).toHaveLength(ids.length);
    await insertSkillCitationRows(
      tx,
      revisions.flatMap((revision) =>
        prepared.rows.map((row) => ({ ...row, ...revision, organizationId })),
      ),
    );
  });
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "skill law watch",
  () => {
    test("the scheduler owner waits for disk, then drains a full page on the next minute without ingestion SELECT", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient();
          const [access] =
            await db.execute(sql`SELECT current_user = pg_get_userbyid(relowner) AS owner,
          has_table_privilege('stella_ingestion', oid,'SELECT') AS readable
          FROM pg_class WHERE oid='public.legislation_work_changes'::regclass`);
          expect(access).toMatchObject({ owner: true, readable: false });
          const start = -2_000_000;
          await db.execute(sql`INSERT INTO legislation_work_changes(id,country,eli) OVERRIDING SYSTEM VALUE
          SELECT ${start}::integer+n,'CZE','fixture/load-watch/'||n FROM generate_series(1,${WORK_PAGE}::integer)n`);
          const run = async (minute: string, value: number) =>
            (
              await runLawWatchBatch({
                db,
                logger,
                signal: new AbortController().signal,
                clock: () => Date.parse(minute),
                config: schedulerBackfillConfig({
                  ...defaultConfig,
                  busyWindows: [
                    { start: "09:00", end: "09:01", timeZone: "UTC" },
                  ],
                }),
                readEbsSignal: async () => ({
                  indicator: "ebs_balance",
                  kind: value < 65 ? "stop" : "normal",
                  value,
                  threshold: 65,
                  observedAt: minute,
                  reason: "Fixture disk balance",
                }),
              })
            ).unwrap();
          try {
            expect(
              DECLARED_SCHEDULER_JOBS.find(
                (job) => job.task === SKILL_LAW_WATCH_TASK,
              )?.schedule,
            ).toEqual({ type: "interval", everyMs: 60_000 });
            expect(await run("2026-12-31T08:59:00Z", 10)).toBeNull();
            expect(await run("2026-12-31T09:00:00Z", 100)).toBeNull();
            const blocker = openClient();
            await blocker.db.transaction(async (tx) => {
              await tx
                .select({ id: legislationWorkChanges.id })
                .from(legislationWorkChanges)
                .where(eq(legislationWorkChanges.id, start + 1))
                .for("update");
              expect(await run("2026-12-31T09:01:00Z", 100)).toBeNull();
            });
            expect(await run("2026-12-31T09:02:00Z", 100)).toMatchObject({
              acknowledged: WORK_PAGE,
              inserted: 0,
            });
          } finally {
            await db
              .delete(legislationWorkChanges)
              .where(
                sql`${legislationWorkChanges.id} BETWEEN ${start + 1} AND ${start + WORK_PAGE}`,
              );
          }
        },
      );
    });

    test.each(["full", "duplicate", "abort", "slow", "busy"] as const)(
      "forty unwatched acts before one watched act: %s",
      async (mode) => {
        await withGatedTestClients(
          process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
          async ({ openClient }) => {
            const controller = new AbortController();
            let now = Date.parse("2026-12-31T12:00:00Z");
            let scanning = false;
            let scans = 0;
            const { db } = openClient({
              logger: {
                logQuery(query) {
                  if (
                    scanning &&
                    query.includes('from "agent_skill_citations"') &&
                    query.includes('order by "agent_skill_citations"."id"')
                  ) {
                    scans++;
                    if (scans === 2) {
                      if (mode === "slow") {
                        now += 2001;
                      }
                      if (mode === "abort") {
                        controller.abort();
                      }
                    }
                  }
                },
              },
            });
            const off = await seedSkillMonitorScaling(db, 1);
            const on = await seedSkillMonitorScaling(db, 1);
            const history = await seedSkillLawHistory(db);
            const start = -3_000_000;
            const acts = Array.from(
              { length: 40 },
              (_, i) => `fixture/disabled/${String(i)}`,
            );
            try {
              await takeLawSuggestions(db, on.organizationId);
              const prepared = await prepareSkillCitations(
                "§ 204/1 o. s. ř.",
                transactionScopedDb(db),
              );
              const row = prepared.rows[0] ?? panic("Missing law");
              await addCitingSkills(off, 1, {
                ...prepared,
                rows: acts.map((eli) => ({ ...row, eli })),
              });
              await addCitingSkills(on, 1, prepared);
              await history.publish({ text: "(1) Lhůta je třicet dní." });
              await db.execute(sql`INSERT INTO legislation_work_changes(id,country,eli) OVERRIDING SYSTEM VALUE
                SELECT ${start}::integer+n,'CZE',CASE WHEN n=40 THEN ${history.eli} WHEN n=1 AND ${mode === "duplicate"}::boolean THEN 'fixture/disabled/0' ELSE 'fixture/disabled/'||n END FROM generate_series(0,40)n`);
              const remaining = () =>
                db.$count(
                  legislationWorkChanges,
                  sql`${legislationWorkChanges.id} BETWEEN ${start} AND ${start + 40}`,
                );
              const tick = async (signal: AbortSignal) => {
                let checks = 0;
                scanning = true;
                const result = await runLawWatchBatch({
                  db,
                  logger,
                  signal,
                  clock: () => now,
                  config: schedulerBackfillConfig({
                    ...defaultConfig,
                    busyWindows: [],
                  }),
                  readEbsSignal: async () => {
                    checks++;
                    const busy = mode === "busy" && scans === 2 && checks > 1;
                    return {
                      indicator: "ebs_balance",
                      kind: busy ? "stop" : "normal",
                      value: busy ? 10 : 100,
                      threshold: 65,
                      observedAt: new Date(now).toISOString(),
                      reason: "Fixture disk balance",
                    };
                  },
                });
                scanning = false;
                now += 60_000;
                return result.unwrap();
              };
              const first = await tick(controller.signal);
              if (mode === "duplicate") {
                expect(
                  await db.$count(
                    legislationWorkChanges,
                    eq(legislationWorkChanges.id, start + 1),
                  ),
                ).toBe(1);
              }
              const interrupted = mode !== "full" && mode !== "duplicate";
              if (interrupted) {
                expect(scans).toBe(2);
                expect(await remaining()).toBe(39);
                await tick(new AbortController().signal);
              } else {
                expect(first?.queuedAtStart).toBeGreaterThanOrEqual(41);
              }
              expect(await remaining()).toBe(interrupted ? 23 : 25);
              await tick(new AbortController().signal);
              expect(await remaining()).toBe(interrupted ? 7 : 9);
              expect(await tick(new AbortController().signal)).toMatchObject({
                inserted: 1,
              });
              expect(await remaining()).toBe(0);
              expect(scans).toBe(41);
            } finally {
              await db
                .delete(legislationWorkChanges)
                .where(
                  sql`${legislationWorkChanges.id} BETWEEN ${start} AND ${start + 40}`,
                );
              await on.cleanup();
              await off.cleanup();
              await history.cleanup();
            }
          },
        );
      },
    );

    test.each(["changed", "restored", "removed"] as const)(
      "today's wording precedes a future version with the provision %s",
      async (future) => {
        await withGatedTestClients(
          process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
          async ({ openClient }) => {
            const { db } = openClient();
            const owner = await seedSkillMonitorScaling(db, 1);
            const { organizationId } = owner;
            const history = await seedSkillLawHistory(db);
            try {
              await takeLawSuggestions(db, organizationId);
              const legislationDb = transactionScopedDb(db);
              const prepared = await prepareSkillCitations(
                "§ 204/1 o. s. ř.",
                legislationDb,
              );
              await addCitingSkills(owner, 1, prepared);
              const current = "(1) Lhůta je dvacet dní.";
              const later = "(1) Lhůta je třicet dní.";
              await history.publish({ from: "2022-01-01", text: current });
              await history.publish({
                text: {
                  removed: null,
                  restored: history.previously,
                  changed: later,
                }[future],
              });
              const [work] = await db
                .select()
                .from(legislationWorkChanges)
                .where(eq(legislationWorkChanges.eli, history.eli))
                .orderBy(desc(legislationWorkChanges.id))
                .limit(1);
              await processSkillLawChange(
                db,
                work ?? panic("Missing change"),
                legislationDb,
              );
              const rows = await db
                .select({ evidence: signals.evidence })
                .from(signals)
                .where(eq(signals.organizationId, organizationId))
                .orderBy(signals.id);
              expect(rows.map((row) => row.evidence)).toMatchObject([
                { now: current, inForce: "2022-01-01" },
                ...(future === "changed"
                  ? [{ now: later, inForce: "2099-01-01" }]
                  : []),
              ]);
            } finally {
              await owner.cleanup();
              await history.cleanup();
            }
          },
        );
      },
    );

    test.each([
      { ahead: 30, minutes: 1 },
      { ahead: 64, minutes: 2 },
      { ahead: 200, minutes: 4 },
    ])(
      "another organization behind $ahead capped citations is reached on minute $minutes",
      async ({ ahead, minutes }) => {
        await withGatedTestClients(
          process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
          async ({ openClient }) => {
            const { db } = openClient({ max: 4 });
            const owner = await seedSkillMonitorScaling(db, 1);
            const other = await seedSkillMonitorScaling(db, 1);
            const { organizationId } = owner;
            const history = await seedSkillLawHistory(db);
            const legislationDb = transactionScopedDb(db);
            try {
              await takeLawSuggestions(db, organizationId);
              const body = "§ 204/1 o. s. ř.";
              const prepared = await prepareSkillCitations(body, legislationDb);
              expect(prepared.rows).toHaveLength(1);
              await addCitingSkills(owner, ahead + 3, prepared);
              await takeLawSuggestions(db, other.organizationId);
              await addCitingSkills(other, 1, prepared);
              await db
                .update(agentSkillCitations)
                .set({ id: "ffffffff-ffff-4fff-8fff-ffffffffffff" })
                .where(
                  eq(agentSkillCitations.organizationId, other.organizationId),
                );
              const latest = "(1) Lhůta je třicet dní.";
              await history.publish({ text: latest });
              const nextWork = async () => {
                const [row] = await db
                  .select()
                  .from(legislationWorkChanges)
                  .where(eq(legislationWorkChanges.eli, history.eli))
                  .orderBy(desc(legislationWorkChanges.id))
                  .limit(1);
                return row ?? panic("Expected waiting citations");
              };
              const run = async () =>
                await processSkillLawChange(
                  db,
                  await nextWork(),
                  legislationDb,
                );
              expect(await run()).toMatchObject({ inserted: 3 });
              const [firstWaiting] = await db
                .select({ skillId: agentSkillCitations.skillId })
                .from(agentSkillCitations)
                .where(eq(agentSkillCitations.organizationId, organizationId))
                .orderBy(agentSkillCitations.id)
                .offset(3)
                .limit(1);
              const start = await nextWork();
              let previous = start;
              for (let minute = 1; minute < minutes; minute++) {
                expect(await run()).toMatchObject({ inserted: 0, deferred: 1 });
                const checkpoint = await nextWork();
                expect(checkpoint.skillCursor).not.toBe(previous.skillCursor);
                expect(checkpoint.skillVersion).toMatchObject({
                  pending: { skillCursor: start.skillCursor },
                });
                previous = checkpoint;
              }
              expect(await run()).toMatchObject({ inserted: 1, deferred: 1 });
              expect(
                await db.$count(
                  signals,
                  eq(signals.organizationId, other.organizationId),
                ),
              ).toBe(1);
              expect(
                await db.$count(
                  signals,
                  eq(signals.organizationId, organizationId),
                ),
              ).toBe(3);
              await db
                .update(signals)
                .set({ createdAt: sql`now() - interval '1 day'` })
                .where(eq(signals.organizationId, organizationId));
              expect(await run()).toMatchObject({ inserted: 3 });
              expect(
                await db.$count(
                  agentSkillLawJobs,
                  eq(
                    agentSkillLawJobs.skillId,
                    firstWaiting?.skillId ?? panic("Missing waiting citation"),
                  ),
                ),
              ).toBe(1);
              if (minutes > 1) {
                return;
              }
              // The return point for A must survive B spanning two version pages.
              await history.publish({
                from: "2097-01-01",
                text: "(1) Lhůta je deset dní.",
              });
              await history.publish({
                from: "2098-01-01",
                text: "(1) Lhůta je dvacet dní.",
              });
              expect(await run()).toMatchObject({ inserted: 2, deferred: 1 });
              expect((await nextWork()).skillVersion).toHaveProperty("pending");
              expect(await run()).toMatchObject({ inserted: 0, deferred: 1 });
              await db
                .update(signals)
                .set({ createdAt: sql`now() - interval '1 day'` })
                .where(eq(signals.organizationId, organizationId));
              expect(await run()).toMatchObject({ inserted: 2 });
              expect(await run()).toMatchObject({ inserted: 1 });
              expect(
                await db.$count(
                  signals,
                  eq(signals.organizationId, organizationId),
                ),
              ).toBe(9);
              expect(
                await db.$count(
                  signals,
                  eq(signals.organizationId, other.organizationId),
                ),
              ).toBe(3);
            } finally {
              await other.cleanup();
              await owner.cleanup();
              await history.cleanup();
            }
          },
        );
      },
    );

    test("a full citation page publishes three distinct skills per UTC day, waits through restarts and replaces pending wording", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient({ max: 4 });
          const owner = await seedSkillMonitorScaling(db, 1);
          const { organizationId } = owner;
          const history = await seedSkillLawHistory(db);
          const legislationDb = transactionScopedDb(db);
          try {
            await takeLawSuggestions(db, organizationId);
            const body = "§ 204/1 o. s. ř.";
            const prepared = await prepareSkillCitations(body, legislationDb);
            expect(prepared.rows).toHaveLength(1);
            await addCitingSkills(owner, 8, prepared);
            const latest = "(1) Lhůta je třicet dní.";
            await history.publish({ text: latest });
            const nextWork = async () => {
              const [row] = await db
                .select()
                .from(legislationWorkChanges)
                .where(eq(legislationWorkChanges.eli, history.eli))
                .orderBy(desc(legislationWorkChanges.id))
                .limit(1);
              return row ?? panic("Expected waiting citations");
            };
            const emitted = async () =>
              await db
                .select({ evidence: signals.evidence })
                .from(signals)
                .where(eq(signals.organizationId, organizationId));
            const run = async () =>
              await processSkillLawChange(db, await nextWork(), legislationDb);
            const work = await nextWork();
            const first = await Promise.all([
              processSkillLawChange(db, work, legislationDb),
              processSkillLawChange(db, work, legislationDb),
            ]);
            expect(
              first.map((r) => r.inserted).toSorted((a, b) => a - b),
            ).toEqual([0, 3]);
            expect(await run()).toMatchObject({ inserted: 0, deferred: 1 });
            const dayOne = await emitted();
            expect(dayOne).toHaveLength(3);
            expect(
              new Set(
                dayOne.map(
                  ({ evidence }) =>
                    evidence.kind === SIGNAL_KIND.LAW_CHANGE &&
                    evidence.skillId,
                ),
              ).size,
            ).toBe(3);
            for (const row of dayOne) {
              expect(row.evidence).toMatchObject({ now: latest });
            }
            const advance = async () =>
              await db
                .update(signals)
                .set({
                  createdAt: sql`${signals.createdAt} - interval '1 day'`,
                })
                .where(eq(signals.organizationId, organizationId));
            // The first three have seen the old notice. The pending five
            // must get the corrected text, even from the original queue item.
            const waiting = await nextWork();
            const corrected = "(1) Lhůta je čtyřicet dní.";
            await history.publish({ text: corrected });
            await advance();
            expect(
              await processSkillLawChange(db, waiting, legislationDb),
            ).toMatchObject({ inserted: 3, deferred: 1 });
            expect(await run()).toMatchObject({ inserted: 0, deferred: 1 });
            await advance();
            expect(await run()).toMatchObject({ inserted: 2, acknowledged: 1 });
            const all = await emitted();
            expect(all).toHaveLength(8);
            expect(
              new Set(
                all.map(
                  ({ evidence }) =>
                    evidence.kind === SIGNAL_KIND.LAW_CHANGE &&
                    evidence.skillId,
                ),
              ).size,
            ).toBe(8);
            expect(
              all.filter(
                ({ evidence }) =>
                  evidence.kind === SIGNAL_KIND.LAW_CHANGE &&
                  evidence.now === corrected,
              ),
            ).toHaveLength(5);
            expect(
              await db.$count(
                agentSkillLawJobs,
                eq(agentSkillLawJobs.organizationId, organizationId),
              ),
            ).toBe(8);
          } finally {
            await owner.cleanup();
            await history.cleanup();
          }
        },
      );
    });

    test.each(["dated", "undated"] as const)(
      "%s changes follow the active skill and its managers",
      async (kind) => {
        await withGatedTestClients(
          process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
          async ({ openClient }) => {
            const { db } = openClient();
            const owner = await seedSkillMonitorScaling(db, 1);
            const other = await seedSkillMonitorScaling(db, 1);
            const { organizationId, skillId } = owner;
            await takeLawSuggestions(db, organizationId);
            const history = await seedSkillLawHistory(db, kind);
            try {
              await db.insert(member).values({
                id: Bun.randomUUIDv7(),
                userId: other.userId,
                organizationId,
                role: "member",
                createdAt: dbClock.now(),
              });
              const regular = createScopedDb(
                markRlsDatabase(db),
                [],
                organizationId,
                other.userId,
              );
              const legislationDb = transactionScopedDb(db);
              const body = "# Lhůty\n§ 204/1 o. s. ř.\n§ 204/1 o. s. ř.";
              const prepared = await prepareSkillCitations(body, legislationDb);
              expect(prepared.rows).toHaveLength(2);
              await owner.scopedDb(async (tx) => {
                await tx
                  .update(agentSkills)
                  .set({ body, scope: "team", contentHash: "1".repeat(64) })
                  .where(eq(agentSkills.id, skillId));
                await rewriteSkillCitations(tx, {
                  organizationId,
                  skillId,
                  prepared,
                });
              });
              const predicate = eq(agentSkillCitations.skillId, skillId);
              expect(
                await other.scopedDb((tx) =>
                  tx.select().from(agentSkillCitations).where(predicate),
                ),
              ).toEqual([]);
              expect(
                await regular((tx) =>
                  tx.select().from(agentSkillCitations).where(predicate),
                ),
              ).toHaveLength(2);
              const processLatest = async () => {
                const [event] = await db
                  .select()
                  .from(legislationWorkChanges)
                  .where(eq(legislationWorkChanges.eli, history.eli))
                  .orderBy(desc(legislationWorkChanges.id))
                  .limit(1);
                return await processSkillLawChange(
                  db,
                  event ?? panic("Missing work change"),
                  legislationDb,
                );
              };
              await history.publish({
                from: kind === "dated" ? "2098-01-01" : null,
                text: history.previously,
                other: "(2) Jiná pravidla.",
              });
              expect(await processLatest()).toMatchObject({
                inserted: 0,
                acknowledged: 1,
              });
              const expression = await history.publish();
              expect(await processLatest()).toMatchObject({
                inserted: 1,
                acknowledged: 1,
              });
              await db
                .insert(legislationWorkChanges)
                .values({ country: "CZE", eli: history.eli });
              expect(await processLatest()).toMatchObject({
                inserted: 0,
                acknowledged: 1,
              });
              const visible = (role: "owner" | "member") =>
                and(
                  eq(signals.kind, SIGNAL_KIND.LAW_CHANGE),
                  signalListConditions({
                    organizationId,
                    memberRole: sessionMemberRole(role),
                    view: SIGNAL_VIEW.OPEN,
                    now: new Date("2026-12-17T10:00:00Z"),
                  }),
                );
              expect(
                await regular((tx) =>
                  tx.select().from(signals).where(visible("member")),
                ),
              ).toEqual([]);
              const observed = await owner.scopedDb((tx) =>
                tx
                  .select({ evidence: signals.evidence })
                  .from(signals)
                  .where(visible("owner")),
              );
              expect(observed).toHaveLength(1);
              expect(observed[0]?.evidence).toMatchObject({
                skillId,
                passageCount: 2,
                previously: history.previously,
                inForce: kind === "dated" ? "2099-01-01" : null,
              });
              const notices = async () =>
                await loadSkillLawNotices({
                  scopedDb: regular,
                  organizationId,
                  memberRole: sessionMemberRole("member"),
                  skillIds: [skillId],
                });
              const original = await notices();
              expect(original).toMatchObject([
                {
                  inForce: kind === "dated" ? "2099-01-01" : null,
                  review: null,
                },
              ]);
              const corrected = "(1) Odvolání se podává do dvaceti dnů.";
              expect(await history.publish({ text: corrected })).toBe(
                expression,
              );
              expect(await processLatest()).toMatchObject({
                inserted: 1,
                acknowledged: 1,
              });
              await db
                .insert(legislationWorkChanges)
                .values({ country: "CZE", eli: history.eli });
              expect(await processLatest()).toMatchObject({
                inserted: 0,
                acknowledged: 1,
              });
              const revisions = await owner.scopedDb((tx) =>
                tx
                  .select({ evidence: signals.evidence })
                  .from(signals)
                  .where(visible("owner")),
              );
              expect(revisions).toHaveLength(2);
              expect(revisions).toContainEqual({
                evidence: expect.objectContaining({ now: corrected }),
              });
              const updated = await notices();
              expect(updated).toHaveLength(1);
              expect(updated[0]?.signalId).not.toBe(original[0]?.signalId);
              await owner.scopedDb((tx) =>
                tx.delete(agentSkills).where(eq(agentSkills.id, skillId)),
              );
              expect(
                await db.select().from(agentSkillCitations).where(predicate),
              ).toEqual([]);
              expect(
                await owner.scopedDb((tx) =>
                  tx.select().from(signals).where(visible("owner")),
                ),
              ).toEqual([]);
            } finally {
              await history.cleanup();
              await owner.cleanup();
              await other.cleanup();
            }
          },
        );
      },
    );

    test("a law change with several signals is announced once to the organization", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient();
          const owner = await seedSkillMonitorScaling(db, 1);
          const { organizationId, skillId, userId } = owner;
          await takeLawSuggestions(db, organizationId);
          const history = await seedSkillLawHistory(db);
          try {
            const legislationDb = transactionScopedDb(db);
            const body = "§ 204/1 o. s. ř.\n§ 204/2 o. s. ř.";
            const prepared = await prepareSkillCitations(body, legislationDb);
            expect(prepared.rows).toHaveLength(2);
            await owner.scopedDb(async (tx) => {
              await tx
                .update(agentSkills)
                .set({ body, scope: "team", contentHash: "1".repeat(64) })
                .where(eq(agentSkills.id, skillId));
              await rewriteSkillCitations(tx, {
                organizationId,
                skillId,
                prepared,
              });
            });
            await history.publish({ other: "(2) Jiná pravidla." });
            const [work] = await db
              .select()
              .from(legislationWorkChanges)
              .where(eq(legislationWorkChanges.eli, history.eli))
              .orderBy(desc(legislationWorkChanges.id))
              .limit(1);
            using tab = openOrganizationTab({ organizationId, userId });
            const outcome = await processSkillLawChange(
              db,
              work ?? panic("Missing work change"),
              legislationDb,
            );
            const announced = await tab.announcementsOf(RESOURCE_TYPE.SIGNAL);
            expect(outcome).toMatchObject({ inserted: 2, acknowledged: 1 });
            expect(announced).toBe(1);
            // Each signal starts the job of the citation it was found under.
            const jobs = await db
              .select({
                anchor: agentSkillCitations.anchor,
                provision: agentSkillCitations.provision,
                title: signals.title,
              })
              .from(agentSkillLawJobs)
              .innerJoin(signals, eq(signals.id, agentSkillLawJobs.signalId))
              .innerJoin(
                agentSkillCitations,
                eq(agentSkillCitations.id, agentSkillLawJobs.citationId),
              )
              .where(eq(agentSkillLawJobs.organizationId, organizationId));
            expect(new Set(jobs.map(({ anchor }) => anchor)).size).toBe(2);
            for (const { provision, title } of jobs) {
              expect(title).toBe(provision);
            }
          } finally {
            await history.cleanup();
            await owner.cleanup();
          }
        },
      );
    });
  },
);
