import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { agentSkillResources, agentSkills } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { seedSkillLawHistory } from "@/api/tests/helpers/skill-law-history";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { seedSkillMonitorScaling } from "@/api/tests/read-scaling/skill-monitor";

import { prepareSkillCitations, rewriteSkillCitations } from "./citations";
import { readSkillDeadlineSuggestion } from "./deadline-suggestion";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "deadline suggestions from active instructions and Context files",
  () => {
    test.each(["dated", "undated"] as const)(
      "%s citations use the exact provision and deduplicate files",
      async (kind) => {
        await withGatedTestClients(
          process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
          async ({ openClient }) => {
            const { db } = openClient();
            const owner = await seedSkillMonitorScaling(db, 1);
            const history = await seedSkillLawHistory(db, kind);
            const { organizationId, skillId, safeDb } = owner;
            const corpus = transactionScopedDb(db);
            let reads = 0;
            const legislationDb: LegislationReadDb = async (fn) => {
              reads += 1;
              return await corpus(fn);
            };
            const suggest = async () => {
              reads = 0;
              return await readSkillDeadlineSuggestion({
                organizationId,
                skillId,
                safeDb,
                legislationDb,
              });
            };
            const save = async (body: string) => {
              const prepared = await prepareSkillCitations(body, corpus);
              expect(prepared.unresolved).toBe(0);
              await owner.scopedDb(async (tx) => {
                await tx
                  .update(agentSkills)
                  .set({ body })
                  .where(eq(agentSkills.id, skillId));
                await rewriteSkillCitations(tx, {
                  organizationId,
                  skillId,
                  prepared,
                });
              });
            };
            try {
              await save("Lhůta 15 dnů.\n§ 204/2 o. s. ř.");
              expect(await suggest()).toBeNull();

              const content = "§ 204/1 o. s. ř.\n§ 204/1 o. s. ř.";
              await owner.scopedDb(async (tx) => {
                await tx.insert(agentSkillResources).values(
                  ["one", "two"].map((name) => ({
                    id: createSafeId<"agentSkillResource">(),
                    organizationId,
                    skillId,
                    path: `references/${name}.md`,
                    content,
                    sizeBytes: Buffer.byteLength(content),
                  })),
                );
              });
              expect(await suggest()).toBe("deadline");
              expect(reads).toBe(1);

              await owner.scopedDb(async (tx) => {
                await tx
                  .delete(agentSkillResources)
                  .where(eq(agentSkillResources.skillId, skillId));
              });
              expect(await suggest()).toBeNull();

              await save(content);
              if (kind === "undated") {
                await history.publish({
                  from: null,
                  text: "(1) Odvolání se podává u soudu.",
                });
              }
              expect(await suggest()).toBe("deadline");
              expect(reads).toBe(kind === "dated" ? 1 : 0);
            } finally {
              await owner.cleanup();
              await history.cleanup();
            }
          },
        );
      },
    );
  },
);
