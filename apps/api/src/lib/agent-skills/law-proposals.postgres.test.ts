import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { desc, eq } from "drizzle-orm";

import {
  RESOURCE_TYPE,
  SKILL_PROPOSAL_REVIEW_REFUSAL_CODE,
} from "@stll/api-contract";

import { member, user } from "@/api/db/auth-schema";
import {
  agentSkillGrants,
  agentSkillProposals,
  agentSkills,
  legislationWorkChanges,
  signals,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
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
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { processSkillLawChange } from "@/api/lib/scheduler/tasks/skill-law-watch";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { handlerFailure } from "@/api/tests/helpers/agent-skill-db";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  answeredInCloud,
  takeLawSuggestions,
} from "@/api/tests/helpers/law-suggestions";
import { openOrganizationTab } from "@/api/tests/helpers/organization-announcements";
import { seedSkillLawHistory } from "@/api/tests/helpers/skill-law-history";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { seedSkillMonitorScaling } from "@/api/tests/read-scaling/skill-monitor";

import { runDueSkillLawPublication, runSkillLawDraft } from "./law-proposals";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "skill law publication",
  () => {
    test.each(["published", "stale", "superseded before scheduling"] as const)(
      "law proposal publication handles %s",
      async (expected) => {
        await withGatedTestClients(
          process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
          async ({ openClient }) => {
            const { db } = openClient();
            const owner = await seedSkillMonitorScaling(db, 1);
            const history = await seedSkillLawHistory(db);
            const { organizationId, skillId, userId } = owner;
            await takeLawSuggestions(db, organizationId);
            const legislationDb = transactionScopedDb(db);
            const colleagueId = mintAuthProviderId<"user">();
            try {
              await db.insert(user).values({
                id: colleagueId,
                name: "Colleague",
                email: `${colleagueId}@example.test`,
                emailVerified: true,
              });
              await db.insert(member).values({
                id: Bun.randomUUIDv7(),
                userId: colleagueId,
                organizationId,
                role: "member",
                createdAt: new Date("2026-01-01T00:00:00Z"),
              });
              const body =
                "Odvolání do 15 dnů podle § 204/1 o. s. ř.\nKontrola podpisu.";
              const replacement = "Odvolání do 30 dnů podle § 204/1 o. s. ř.";
              const prepared = await prepareSkillCitations(body, legislationDb);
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
              const publish = async (instant: string) =>
                await runDueSkillLawPublication({
                  db,
                  legislationDb,
                  signalId,
                  now: new Date(instant),
                });
              const draft = async (instant: string) =>
                await runSkillLawDraft({
                  db,
                  legislationDb,
                  signalId,
                  now: () => new Date(instant),
                  generate: async () =>
                    await Promise.resolve(
                      answeredInCloud({
                        replacements: [replacement],
                        summary: "Lhůta",
                      }),
                    ),
                });
              using tab = openOrganizationTab({ organizationId, userId });
              const drafted = await draft("2098-02-01T10:00:00Z");
              const announced = await tab.announcementsOf(RESOURCE_TYPE.SIGNAL);
              expect(drafted).toBe("drafted");
              expect(announced).toBe(1);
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
              const scheduledProposal =
                (await read()).at(0) ?? panic("Missing scheduled proposal");
              expect(scheduledProposal.status).toBe("scheduled");
              expect(
                await tryRebase(scheduledProposal.updatedAt),
              ).toMatchObject({
                code: 409,
                refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
              });
              const scheduled = await notices();
              expect(scheduled).toEqual([
                {
                  ...(pending.at(0) ?? panic("Missing notice")),
                  review: { skillId, proposalId: proposal.id },
                },
              ]);
              const reload = async (as: typeof reader) =>
                (
                  await refreshSkillLawNotices(as, [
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
              expect(await reload(reader)).toEqual(scheduled);
              // The colleague reads the skill as everyone in the organization
              // does; only somebody who may edit it is led to the decision.
              const colleague = {
                organizationId,
                scopedDb: createScopedDb(
                  markRlsDatabase(db),
                  [],
                  organizationId,
                  colleagueId,
                ),
                memberRole: sessionMemberRole("member"),
              };
              expect(await reload(colleague)).toEqual(pending);
              await owner.scopedDb((tx) =>
                tx.insert(agentSkillGrants).values({
                  organizationId,
                  skillId,
                  granteeType: "user",
                  granteeUserId: colleagueId,
                  tier: "edit",
                  createdBy: userId,
                }),
              );
              expect(await reload(colleague)).toEqual(scheduled);
              if (expected === "stale") {
                await edit();
              }
              expect(await publish("2098-12-31T22:59:59.999Z")).toBe("idle");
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
              expect(await publish("2098-12-31T23:00:00Z")).toBe(expected);
              expect(await publish("2099-01-01T00:00:00Z")).toBe("idle");
              expect(await currentBody()).toBe(
                expected === "stale" ? "Edited" : proposal.body,
              );
              expect((await read()).at(0)?.status).toBe(
                expected === "stale" ? "stale" : "accepted",
              );
              expect(await notices()).toEqual([]);
              expect(await reload(reader)).toBeUndefined();
            } finally {
              await history.cleanup();
              await owner.cleanup();
              await db.delete(user).where(eq(user.id, colleagueId));
            }
          },
        );
      },
    );
  },
);
