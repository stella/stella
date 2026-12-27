import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, desc, eq } from "drizzle-orm";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { SIGNAL_KIND, SIGNAL_VIEW } from "@stll/api-contract/signals";
import { dbClock } from "@stll/test-kit/db";

import { member } from "@/api/db/auth-schema";
import {
  agentSkillCitations,
  agentSkillLawJobs,
  agentSkills,
  legislationWorkChanges,
  signals,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { loadSkillLawNotices } from "@/api/handlers/chat/skill-law-notices";
import {
  prepareSkillCitations,
  rewriteSkillCitations,
} from "@/api/lib/agent-skills/citations";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { signalListConditions } from "@/api/lib/signals/read";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { takeLawSuggestions } from "@/api/tests/helpers/law-suggestions";
import { openOrganizationTab } from "@/api/tests/helpers/organization-announcements";
import { seedSkillLawHistory } from "@/api/tests/helpers/skill-law-history";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { seedSkillMonitorScaling } from "@/api/tests/read-scaling/skill-monitor";

import { processSkillLawChange } from "./skill-law-watch";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "skill law watch",
  () => {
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
