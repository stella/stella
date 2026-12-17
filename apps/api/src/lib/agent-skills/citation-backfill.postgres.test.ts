import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { desc, eq, inArray, lt } from "drizzle-orm";

import {
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import {
  agentSkillCitations,
  agentSkills,
  databaseBackfillStates,
} from "@/api/db/schema";
import { backfillSkillCitationsStep } from "@/api/lib/agent-skills/citation-backfill";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { backfillEntrypoints } from "@/api/scripts/backfill-entrypoint";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { seedSkillLawHistory } from "@/api/tests/helpers/skill-law-history";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { seedSkillMonitorScaling } from "@/api/tests/read-scaling/skill-monitor";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "active skill citation backfill",
  () => {
    test.each(["dated", "undated"] as const)(
      "%s resumes after interruption, keeps original pins on replay and retries a concurrent edit",
      async (kind) => {
        await withGatedTestClients(
          process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
          async ({ openClient }) => {
            const { db } = openClient();
            const one = await seedSkillMonitorScaling(db, 1);
            const two = await seedSkillMonitorScaling(db, 1);
            const history = await seedSkillLawHistory(db, kind);
            const [first, second] =
              one.skillId < two.skillId ? [one, two] : [two, one];
            const ids = [first.skillId, second.skillId];
            const plan = backfillEntrypoints["skill-citations"]({
              args: ["--apply"],
            });
            const run = `${plan.name}:${first.skillId}`;
            const replay = `${run}:replay`;
            const corpus = transactionScopedDb(db);
            try {
              await db
                .update(agentSkills)
                .set({ body: "§ 204/1 o. s. ř.", contentHash: "1".repeat(64) })
                .where(inArray(agentSkills.id, ids));
              // Start immediately before this test's rows in the shared database.
              const [before] = await db
                .select({ id: agentSkills.id })
                .from(agentSkills)
                .where(lt(agentSkills.id, first.skillId))
                .orderBy(desc(agentSkills.id))
                .limit(1);
              const step = async (
                name: string,
                legislationDb: LegislationReadDb,
              ) => {
                // Reopen for every step. Only the durable checkpoint can resume.
                const runtime = plan.open((options) =>
                  createScriptBackfillRuntime({
                    ...onSuppliedSlot(options, {
                      tryAcquire: async () => true,
                      release: () => undefined,
                    }),
                    name,
                    initialCursor: before?.id ?? null,
                    db,
                    readVerdict: async () => ({ kind: "normal", signals: [] }),
                  }),
                );
                try {
                  return await backfillSkillCitationsStep({
                    runtime,
                    legislationDb,
                    remaining: 1,
                    pageSize: plan.initialSize,
                  });
                } finally {
                  await runtime.close();
                }
              };
              const read = async () =>
                await db
                  .select()
                  .from(agentSkillCitations)
                  .where(inArray(agentSkillCitations.skillId, ids))
                  .orderBy(agentSkillCitations.skillId);
              let edited = false;
              const duringEdit: LegislationReadDb = async (fn) => {
                if (!edited) {
                  edited = true;
                  await first.scopedDb(async (tx) => {
                    await tx
                      .update(agentSkills)
                      .set({ body: "§ 204/2 OSŘ", contentHash: "2".repeat(64) })
                      .where(eq(agentSkills.id, first.skillId));
                  });
                }
                return await corpus(fn);
              };
              expect(await step(run, duringEdit)).toMatchObject({
                done: false,
                value: { scanned: 0, inserted: 0 },
              });
              expect(await read()).toEqual([]);
              expect(await step(run, corpus)).toMatchObject({
                cursor: first.skillId,
                value: { scanned: 1, inserted: 1 },
              });
              expect(await step(run, corpus)).toMatchObject({
                value: { scanned: 1, inserted: 1 },
              });
              const original = await read();
              expect(original).toMatchObject([
                { skillId: first.skillId, anchor: "par_204-odst_2", kind },
                { skillId: second.skillId, anchor: history.anchor, kind },
              ]);
              if (kind === "undated") {
                await history.publish();
              }
              expect((await step(replay, corpus)).value.pinned).toBe(1);
              expect((await step(replay, corpus)).value.pinned).toBe(1);
              expect(await read()).toEqual(original);
            } finally {
              await db
                .delete(databaseBackfillStates)
                .where(inArray(databaseBackfillStates.name, [run, replay]));
              await history.cleanup();
              await two.cleanup();
              await one.cleanup();
            }
          },
        );
      },
    );
  },
);
