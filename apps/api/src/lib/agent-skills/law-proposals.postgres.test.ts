import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { desc, eq } from "drizzle-orm";

import { SKILL_PROPOSAL_REVIEW_REFUSAL_CODE } from "@stll/api-contract";

import { member } from "@/api/db/auth-schema";
import {
  agentSkillGrants,
  agentSkillProposals,
  agentSkills,
  legislationWorkChanges,
  signals,
} from "@/api/db/schema";
import {
  loadSkillLawNotices,
  refreshSkillLawNotices,
} from "@/api/handlers/chat/skill-law-notices";
import updateBase from "@/api/handlers/skills/proposals/base/update";
import reviewSkillProposal from "@/api/handlers/skills/proposals/review";
import {
  prepareSkillCitations,
  rewriteSkillCitations,
} from "@/api/lib/agent-skills/citations";
import { createSafeId } from "@/api/lib/branded-types";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { processSkillLawChange } from "@/api/lib/scheduler/tasks/skill-law-watch";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { handlerFailure } from "@/api/tests/helpers/agent-skill-db";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { seedSkillLawHistory } from "@/api/tests/helpers/skill-law-history";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { seedSkillMonitorScaling } from "@/api/tests/read-scaling/skill-monitor";

import { runSkillLawProposal } from "./law-proposals";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "skill law publication",
  () => {
    test.each([
      "published",
      "stale",
      "demoted",
      "superseded before scheduling",
    ] as const)("law proposal publication handles %s", async (expected) => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient();
          const owner = await seedSkillMonitorScaling(db, 1);
          const history = await seedSkillLawHistory(db);
          const successor =
            expected === "demoted"
              ? await seedSkillMonitorScaling(db, 1)
              : null;
          const { organizationId, skillId, userId } = owner;
          const legislationDb = transactionScopedDb(db);
          try {
            const body =
              "Odvolání do 15 dnů podle § 204/1 o. s. ř.\nKontrola podpisu.";
            const replacement = "Odvolání do 30 dnů podle § 204/1 o. s. ř.";
            const prepared = await prepareSkillCitations(body, legislationDb);
            await owner.scopedDb(async (tx) => {
              await tx
                .update(agentSkills)
                .set({
                  body,
                  scope: "team",
                  reviewPolicy:
                    expected === "published" || expected === "demoted"
                      ? "second_admin"
                      : "direct",
                  contentHash: "1".repeat(64),
                })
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
                work ?? panic("Missing work"),
                legislationDb,
              ),
            ).toMatchObject({ inserted: 1 });
            const [alert] = await db
              .select()
              .from(signals)
              .where(eq(signals.organizationId, organizationId));
            const signalId = alert?.id ?? panic("Missing signal");
            const reader = {
              organizationId,
              scopedDb: owner.scopedDb,
              memberRole: sessionMemberRole("owner"),
            };
            const notices = async () =>
              await loadSkillLawNotices({ ...reader, skillIds: [skillId] });
            const pending = await notices();
            expect(pending).toEqual([
              {
                signalId,
                provision: alert?.title ?? panic("Missing title"),
                inForce: "2099-01-01",
                review: null,
              },
            ]);
            const run = async (instant: string) =>
              await runSkillLawProposal({
                db,
                legislationDb,
                signalId,
                now: new Date(instant),
                generate: async () =>
                  await Promise.resolve({
                    replacements: [replacement],
                    summary: "Lhůta",
                  }),
              });
            expect(await run("2098-02-01T10:00:00Z")).toBe("drafted");
            const read = async () =>
              await db
                .select()
                .from(agentSkillProposals)
                .where(eq(agentSkillProposals.lawSignalId, signalId));
            const proposals = await read();
            expect(proposals).toHaveLength(1);
            const proposal = proposals.at(0) ?? panic("Expected proposal");
            expect(proposal).toMatchObject({
              status: "proposed",
              publishAt: "2099-01-01",
              body: `${replacement}\nKontrola podpisu.`,
            });
            const [updated] = await db
              .select()
              .from(signals)
              .where(eq(signals.id, signalId));
            expect(updated?.evidence).toMatchObject({
              proposalId: proposal.id,
            });
            const context = {
              memberRole: sessionMemberRole("owner"),
              user: { id: userId },
              session: { activeOrganizationId: organizationId },
              scopedDb: owner.scopedDb,
              safeDb: owner.safeDb,
              audit: auditRecorderDouble(),
              params: { skillId, proposalId: proposal.id },
            };
            const edit = async () => {
              await owner.scopedDb((tx) =>
                tx
                  .update(agentSkills)
                  .set({ body: "Edited", contentHash: "2".repeat(64) })
                  .where(eq(agentSkills.id, skillId)),
              );
            };
            const tryRebase = async (version: Date) =>
              handlerFailure(
                await updateBase.handler(
                  createTestHandlerContext<
                    Parameters<typeof updateBase.handler>[0]
                  >({
                    ...context,
                    body: { expectedUpdatedAt: version.toISOString() },
                  }),
                ),
              );
            if (expected === "superseded before scheduling") {
              await edit();
              expect(await tryRebase(proposal.updatedAt)).toMatchObject({
                code: 409,
                refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
              });
              expect((await read()).at(0)?.baseRevisionId).toBe(
                proposal.baseRevisionId,
              );
              return;
            }
            await reviewSkillProposal.handler(
              createTestHandlerContext<
                Parameters<typeof reviewSkillProposal.handler>[0]
              >({
                ...context,
                body: { decision: "scheduled" },
              }),
            );
            expect((await read()).at(0)?.status).toBe("scheduled");
            const scheduled = await notices();
            expect(scheduled).toEqual([
              {
                ...(pending.at(0) ?? panic("Missing notice")),
                review: { skillId, proposalId: proposal.id },
              },
            ]);
            const reload = async (memberRole: typeof reader.memberRole) =>
              (
                await refreshSkillLawNotices({ ...reader, memberRole }, [
                  {
                    id: createSafeId<"chatMessage">(),
                    role: "assistant",
                    revision: 1,
                    edited: false,
                    createdAt: "2098-02-01T10:00:00Z",
                    parts: [],
                    metadata: { skillLawNotices: scheduled },
                  },
                ])
              ).at(0)?.metadata?.skillLawNotices;
            expect(await reload(reader.memberRole)).toEqual(scheduled);
            expect(
              await reload(
                authorizedMemberRole({
                  role: "owner",
                  credential: {
                    type: "attenuated",
                    permissions: { chat: ["create"] },
                  },
                }),
              ),
            ).toEqual(pending);
            const scheduledProposal =
              (await read()).at(0) ?? panic("Missing scheduled proposal");
            expect(scheduledProposal.status).toBe("scheduled");
            expect(await tryRebase(scheduledProposal.updatedAt)).toMatchObject(
              expected === "published" || expected === "demoted"
                ? { code: 403 }
                : {
                    code: 409,
                    refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
                  },
            );
            if (successor) {
              await db.insert(member).values({
                id: Bun.randomUUIDv7(),
                userId: successor.userId,
                organizationId,
                role: "owner",
                createdAt: new Date("2098-01-01T00:00:00Z"),
              });
              await db.insert(agentSkillGrants).values({
                organizationId,
                skillId,
                granteeType: "user",
                granteeUserId: userId,
                tier: "edit",
                createdBy: userId,
              });
              await db
                .update(member)
                .set({ role: "member" })
                .where(eq(member.userId, userId));
            }
            if (expected === "demoted") {
              expect(await reload(sessionMemberRole("member"))).toEqual(
                pending,
              );
            }
            if (expected === "stale") {
              await edit();
            }
            expect(await run("2098-12-31T22:59:59.999Z")).toBe("idle");
            const currentBody = async () =>
              (
                await db
                  .select({ body: agentSkills.body })
                  .from(agentSkills)
                  .where(eq(agentSkills.id, skillId))
              ).at(0)?.body;
            expect(await currentBody()).toBe(
              expected === "stale" ? "Edited" : body,
            );
            expect(await run("2098-12-31T23:00:00Z")).toBe(
              expected === "demoted" ? "stale" : expected,
            );
            expect(await run("2099-01-01T00:00:00Z")).toBe("idle");
            const unchangedBody = expected === "stale" ? "Edited" : body;
            expect(await currentBody()).toBe(
              expected === "published" ? proposal.body : unchangedBody,
            );
            expect((await read()).at(0)?.status).toBe(
              expected === "published" ? "accepted" : "stale",
            );
            expect(await notices()).toEqual([]);
            expect(await reload(reader.memberRole)).toBeUndefined();
          } finally {
            await history.cleanup();
            await owner.cleanup();
            await successor?.cleanup();
          }
        },
      );
    });
  },
);
