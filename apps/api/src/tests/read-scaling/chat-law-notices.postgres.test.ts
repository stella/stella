import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { desc, eq } from "drizzle-orm";

import { agentSkills, legislationWorkChanges } from "@/api/db/schema";
import { loadSkillLawNotices } from "@/api/handlers/chat/skill-law-notices";
import {
  prepareSkillCitations,
  rewriteSkillCitations,
} from "@/api/lib/agent-skills/citations";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { processSkillLawChange } from "@/api/lib/scheduler/tasks/skill-law-watch";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { takeLawSuggestions } from "@/api/tests/helpers/law-suggestions";
import { seedSkillLawHistory } from "@/api/tests/helpers/skill-law-history";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";

import { readScalingViolations } from "./measurement";
import { seedSkillMonitorScaling } from "./skill-monitor";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "chat law notice read scaling",
  () => {
    test("one scoped lookup finds a pending change on the last of 10 or 200 skills", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const owner = await seedSkillMonitorScaling(db, 1);
        const { organizationId, scopedDb, skillId, userId } = owner;
        await takeLawSuggestions(db, organizationId);
        const history = await seedSkillLawHistory(db);
        try {
          const legislationDb = transactionScopedDb(db);
          const body = "Lhůta podle § 204/1 o. s. ř.";
          const prepared = await prepareSkillCitations(body, legislationDb);
          await scopedDb(async (tx) => {
            await tx
              .update(agentSkills)
              .set({ body, contentHash: "1".repeat(64) })
              .where(eq(agentSkills.id, skillId));
            await rewriteSkillCitations(tx, {
              organizationId,
              skillId,
              prepared,
            });
          });
          await history.publish();
          const [work] = await db
            .select()
            .from(legislationWorkChanges)
            .where(eq(legislationWorkChanges.eli, history.eli))
            .orderBy(desc(legislationWorkChanges.id))
            .limit(1);
          expect(
            await processSkillLawChange(
              db,
              work ?? panic("Missing law change"),
              legislationDb,
            ),
          ).toMatchObject({ inserted: 1 });

          // Scoped transactions may check invitation eligibility before setting
          // RLS. Charge exactly one statement beyond the measured setup cost.
          const setup = await runWithMeasuredQueryCounter(async (counter) => {
            await scopedDb(async () => await Promise.resolve());
            return counter.count;
          });
          const otherIds = Array.from({ length: 199 }, () =>
            createSafeId<"agentSkill">(),
          );
          const measure = async (previous: number, size: number) => {
            await scopedDb(async (tx) => {
              await tx.insert(agentSkills).values(
                otherIds.slice(previous - 1, size - 1).map((id, index) => ({
                  id,
                  organizationId,
                  userId,
                  scope:
                    index + previous < LIMITS.agentSkillsPerUser
                      ? ("private" as const)
                      : ("team" as const),
                  origin: "authored" as const,
                  slug: `review-${id}`,
                  name: `Review ${String(index + previous)}`,
                  description: "Review filing instructions.",
                  body: "Check the signature.",
                  contentHash: "0".repeat(64),
                })),
              );
            });
            return await runWithMeasuredQueryCounter(async (counter) => {
              const notices = await loadSkillLawNotices({
                scopedDb,
                organizationId,
                memberRole: sessionMemberRole("owner"),
                skillIds: [...otherIds.slice(0, size - 1), skillId],
              });
              expect(notices).toHaveLength(1);
              return {
                rows: notices.length,
                responseBytes: Buffer.byteLength(JSON.stringify(notices)),
                statements: counter.count,
                transactionRoundTrips: counter.transactions,
              };
            });
          };

          const small = await measure(1, 10);
          const large = await measure(10, 200);
          expect(small.statements).toBe(setup + 1);
          expect(small.transactionRoundTrips).toBe(2);
          expect(
            readScalingViolations({
              small,
              large,
              // One optional feature read, one RLS setup and one notice read.
              budget: { maxStatements: 3, maxTransactionRoundTrips: 2 },
            }),
          ).toEqual([]);
        } finally {
          await history.cleanup();
          await owner.cleanup();
        }
      });
    });
  },
);
