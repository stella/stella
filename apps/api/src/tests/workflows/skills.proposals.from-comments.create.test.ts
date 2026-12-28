import { spyOn } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db";
import {
  agentSkillComments,
  agentSkillProposals,
  agentSkills,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import proposeFromComments from "@/api/handlers/skills/proposals/from-comments/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import * as model from "@/api/lib/tanstack-ai-generate";
import {
  insertTestSkill,
  latestTestSkillRevisionId,
} from "@/api/tests/helpers/agent-skill-db";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { wireOrgAIConfig } from "@/api/tests/helpers/provider-wire-contract";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

testRlsWriteWorkflow(
  proposeFromComments,
  "chosen notes become one proposal to review, also when they are sent twice, stay open and leave the published skill as it is",
  async (verify, { ids, testDb }) => {
    const published = "Check the lease. Ask about rent.";
    const revised = "Check the lease the client signed. Ask about rent.";
    const summary = "Names the lease.";
    const organizationId = ids.orgA;
    const seedSkill = async () =>
      await insertTestSkill(testDb, {
        body: published,
        organizationId,
        scope: "team",
        userId: ids.userAdmin,
      });
    const skillId = await seedSkill();
    const otherSkillId = await seedSkill();
    const elsewhere = createSafeId<"agentSkillComment">();
    const chosen = createSafeId<"agentSkillComment">();
    const left = createSafeId<"agentSkillComment">();
    const revisionId = await latestTestSkillRevisionId(testDb, skillId);
    await testDb.insert(agentSkillComments).values({
      id: elsewhere,
      anchorText: "lease",
      authorId: ids.userA2,
      body: "On another skill.",
      organizationId,
      rangeEnd: 15,
      rangeStart: 10,
      revisionId: await latestTestSkillRevisionId(testDb, otherSkillId),
      skillId: otherSkillId,
    });
    await testDb.insert(agentSkillComments).values(
      [
        { id: chosen, anchorText: "lease", body: "Which lease?" },
        { id: left, anchorText: "rent", body: "Say what rent covers." },
      ].map((note) => ({
        ...note,
        authorId: ids.userA2,
        organizationId,
        rangeEnd: published.indexOf(note.anchorText) + note.anchorText.length,
        rangeStart: published.indexOf(note.anchorText),
        revisionId,
        skillId,
      })),
    );
    const auditEvents: AuditEvent[] = [];
    const input = (commentId: typeof chosen) =>
      createTestHandlerContext<
        Parameters<typeof proposeFromComments.handler>[0]
      >({
        audit: auditRecorderDouble((events) => {
          auditEvents.push(...events);
        }),
        body: v.parse(proposeFromComments.config.body, {
          commentIds: [commentId],
        }),
        memberRole: sessionMemberRole("owner"),
        modelAdmission: testModelAdmission(
          organizationId,
          "skills.propose-from-comments",
        ),
        orgAIConfig: wireOrgAIConfig({
          provider: "openai",
          apiKey: "fixture",
          chatModel: "gpt-5.4-mini",
        }),
        params: v.parse(proposeFromComments.config.params, { skillId }),
        safeDb: asTestRaw<SafeDb>(
          createSafeDb(testDb, [], organizationId, ids.userAdmin),
        ),
        scopedDb: createScopedDb(testDb, [], organizationId, ids.userAdmin),
        request: new Request("https://example.test/v1/skills", {
          method: "POST",
        }),
        session: { activeOrganizationId: organizationId },
        user: { id: ids.userAdmin },
      });
    const read = async () => ({
      audit: auditEvents.map(({ action, resourceId, metadata }) => ({
        action,
        metadata,
        resourceId,
      })),
      notes: new Set(
        await testDb
          .select({
            id: agentSkillComments.id,
            resolvedAt: agentSkillComments.resolvedAt,
          })
          .from(agentSkillComments)
          .where(eq(agentSkillComments.skillId, skillId)),
      ),
      proposals: await testDb
        .select({
          id: agentSkillProposals.id,
          authorId: agentSkillProposals.authorId,
          baseRevisionId: agentSkillProposals.baseRevisionId,
          body: agentSkillProposals.body,
          status: agentSkillProposals.status,
          summary: agentSkillProposals.summary,
        })
        .from(agentSkillProposals)
        .where(eq(agentSkillProposals.skillId, skillId)),
      instructions: await testDb
        .select({ body: agentSkills.body })
        .from(agentSkills)
        .where(eq(agentSkills.id, skillId)),
    });
    const unchanged = {
      notes: new Set([
        { id: chosen, resolvedAt: null },
        { id: left, resolvedAt: null },
      ]),
      instructions: [{ body: published }],
    };
    // The model is the one boundary replaced.
    const answer = spyOn(
      model,
      "generateTanStackObjectForTask",
    ).mockResolvedValue({
      markdown: revised,
      summary,
    });
    try {
      await verify({
        read,
        before: { ...unchanged, audit: [], proposals: [] },
        refused: input(elsewhere),
        refusal: {
          code: 404,
          response: { code: "not_found", message: "Comment not found" },
        },
        retry: () => input(chosen),
        replay: "stored-response",

        seededIds: [skillId, otherSkillId, chosen, left, elsewhere, revisionId],
        createdResponse: {
          idKey: "id",
          expected: (id) => ({
            id,
            summary,
            ranOn: { target: "cloud" },
          }),
        },
        created: (id) => ({
          ...unchanged,
          audit: [
            {
              action: AUDIT_ACTION.CREATE,
              metadata: { skillId, commentIds: [chosen] },
              resourceId: id,
            },
          ],
          proposals: [
            {
              id,
              authorId: ids.userAdmin,
              baseRevisionId: revisionId,
              body: revised,
              status: "draft",
              summary,
            },
          ],
        }),
      });
    } finally {
      answer.mockRestore();
      await testDb
        .delete(agentSkills)
        .where(inArray(agentSkills.id, [skillId, otherSkillId]));
    }
  },
);
