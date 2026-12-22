import { and, eq } from "drizzle-orm";
import { ok } from "node:assert";

import type { AuditAction } from "@stll/api-contract/audit-log";

import { agentSkillRevisions, auditLogs } from "@/api/db/schema";
import getSkill from "@/api/handlers/skills/get";
import { hashSkillPackageContent } from "@/api/lib/agent-skills/content-hash";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type FieldDiffs,
} from "@/api/lib/audit-log";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { seedSkillExportScaling } from "@/api/tests/read-scaling/skill-export";

const start = new Date("2099-01-01T00:00:00.000Z");
// Exercise the trigger's exact 1 ms floor without relying on wall time.
const next = new Date(start.getTime() + 1);
const conflict = {
  code: 409,
  response: {
    code: VERSION_CONFLICT_ERROR_CODE,
    message:
      "Skill changed while you were editing. Keep a copy of your edits, reload the latest version and reconcile the changes.",
  },
};
const editFixture = ({
  skillId,
  organizationId,
  userId,
  safeDb,
  scopedDb,
  recordAuditEvent,
  resourceId,
}: Awaited<ReturnType<typeof seedSkillExportScaling>>) => {
  const context = {
    audit: recordAuditEvent,
    safeDb,
    scopedDb,
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
    memberRole: sessionMemberRole("member"),
    params: { skillId },
  };
  const read = async () => {
    const skill = await getSkill.handler(
      createTestHandlerContext<Parameters<typeof getSkill.handler>[0]>(context),
    );
    ok("body" in skill);
    const { body, contentHash, updatedAt, resources } = skill;
    return await scopedDb(async (tx) => ({
      body,
      contentHash,
      updatedAt,
      targetId: resources.at(0)?.id,
      files: resources.map(({ path, content, sizeBytes }) => ({
        path,
        content,
        sizeBytes,
      })),
      revisions: await tx
        .select({
          number: agentSkillRevisions.revisionNumber,
          body: agentSkillRevisions.body,
          contentHash: agentSkillRevisions.contentHash,
        })
        .from(agentSkillRevisions)
        .where(eq(agentSkillRevisions.skillId, skillId)),
      events: await tx
        .select({
          userId: auditLogs.userId,
          action: auditLogs.action,
          resourceId: auditLogs.resourceId,
          changes: auditLogs.changes,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, organizationId),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.AGENT_SKILL),
          ),
        ),
    }));
  };

  const original = "Read the references.";
  const target = {
    path: "references/ref-0000.md",
    content: "Reference 0\n",
    sizeBytes: 12,
  };
  const sibling = {
    path: "references/ref-0001.md",
    content: "Reference 1\n",
    sizeBytes: 12,
  };
  const before = {
    body: original,
    contentHash: "0".repeat(64),
    updatedAt: start,
    targetId: resourceId,
    files: [target, sibling],
    revisions: [{ number: 1, body: original, contentHash: "0".repeat(64) }],
    events: [],
  };
  const saved = ({
    body = original,
    file = target,
    added = [],
    action = AUDIT_ACTION.UPDATE,
    changes,
  }: {
    body?: string;
    file?: typeof target;
    /** Files the write created, sorted after the seeded ones. */
    added?: (typeof target)[];
    action?: AuditAction;
    changes: FieldDiffs;
  }) => {
    const files = [file, sibling, ...added];
    const contentHash = hashSkillPackageContent({
      body,
      name: "Export scaling",
      description: "Export scaling fixture.",
      compatibility: null,
      license: null,
      metadata: {},
      version: null,
      resources: files,
    });
    // Only an instruction edit updates the body revision. This author's edit folds into the unanchored revision.
    return {
      ...before,
      body,
      contentHash,
      updatedAt: next,
      files,
      revisions:
        body === original
          ? before.revisions
          : [{ number: 1, body, contentHash }],
      events: [{ userId, action, resourceId: skillId, changes }],
    };
  };
  return {
    context,
    skillId,
    resourceId,
    target,
    start,
    next,
    conflict,
    read,
    before,
    saved,
  };
};

export const withSkillEditWorkflow = async (
  databaseUrl: string,
  run: (fixture: ReturnType<typeof editFixture>) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const seed = await seedSkillExportScaling(openClient().db, 2, start);
    try {
      await run(editFixture(seed));
    } finally {
      await seed.cleanup();
    }
  });
