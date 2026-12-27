import { panic } from "better-result";
import { eq } from "drizzle-orm";
import { strictEqual } from "node:assert";

import type { SafeDb } from "@/api/db/safe-db";
import { agentSkills, auditLogs, skillBuilds } from "@/api/db/schema";
import decideCitation, {
  readCitationReview,
} from "@/api/handlers/skill-builds/review";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  decideCitation,
  "two decisions from the same reading of one citation",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ database: db, organizationId, userId, context }) => {
        const skillId = createSafeId<"agentSkill">();
        const buildId = createSafeId<"skillBuild">();
        const contentHash = "b".repeat(64);
        await db.insert(agentSkills).values({
          id: skillId,
          organizationId,
          userId,
          scope: "private",
          origin: "authored",
          slug: "notice",
          name: "Notice",
          description: "Review the notice period.",
          body: "The notice period in clause 8.2 is six months.",
          contentHash,
          citationsCheckedBuildId: buildId,
          citationsCheckedAt: new Date("2026-03-20T12:00:00Z"),
          citationsCheckedHash: contentHash,
        });
        await db.insert(skillBuilds).values({
          id: buildId,
          organizationId,
          userId,
          skillId,
          mode: "stella",
          checkBasis: contentHash,
          checks: [
            { path: "SKILL.md", citation: "clause 8.2", state: "unverified" },
          ],
        });
        const request = (method: "GET" | "POST") => ({
          ...context(
            new Request(
              `https://example.test/v1/skill-builds/skills/${skillId}/citation-review`,
              { method },
            ),
            "/v1/skill-builds/skills/:skillId/citation-review",
          ),
          params: { skillId },
        });
        const open = async () => {
          const response = await readCitationReview.handler(
            createTestHandlerContext<
              Parameters<typeof readCitationReview.handler>[0]
            >(request("GET")),
          );
          if (!("review" in response) || !response.review) {
            return panic("Expected a published review");
          }
          const item =
            response.review.items.at(0) ?? panic("Expected a citation");
          return {
            key: item.key,
            checked: item.checkedAt === null,
            expectedCopyVersion: response.review.copyVersion,
          };
        };
        // The pair must have two transactions open before either locks the skill.
        const ready = Promise.withResolvers<true>();
        let entrants = 0;
        await verify({
          open,
          read: async () =>
            await db
              .select({ review: agentSkills.citationReview })
              .from(agentSkills)
              .where(eq(agentSkills.id, skillId)),
          countWrites: async () =>
            await db.$count(auditLogs, eq(auditLogs.resourceId, skillId)),
          write: async (decision, body) => {
            const post = request("POST");
            const race = decision === "one of two" || decision === "two of two";
            const safeDb: SafeDb = async (run, retry) =>
              await post.safeDb(async (tx) => {
                if (race) {
                  entrants += 1;
                  if (entrants === 2) {
                    ready.resolve(true);
                  }
                  await ready.promise;
                }
                return await run(tx);
              }, retry);
            return await decideCitation.handler(
              createTestHandlerContext<
                Parameters<typeof decideCitation.handler>[0]
              >({ ...post, safeDb, body }),
            );
          },
        });
        strictEqual(entrants, 2);
      },
      { max: 2 },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
