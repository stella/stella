import { and, eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";

import type { SkillState } from "@stll/api-contract";
import type { AuditAction } from "@stll/api-contract/audit-log";

import {
  agentSkillResources,
  agentSkillRevisions,
  auditLogs,
} from "@/api/db/schema";
import getSkill from "@/api/handlers/skills/get";
import updateSkill from "@/api/handlers/skills/update";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import { hashSkillPackageContent } from "@/api/lib/agent-skills/content-hash";
import { workingCopyVersion } from "@/api/lib/agent-skills/copy-version";
import {
  NEW_SKILL_USE,
  type SkillUse,
} from "@/api/lib/agent-skills/skill-publication";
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
/** The copy as seeded, and the ones the first saves make of it. */
const COPY = {
  first: workingCopyVersion({ draftWrites: 0, skillWrites: 1 }),
  /** After one edit of a skill nobody has published. */
  edited: workingCopyVersion({ draftWrites: 0, skillWrites: 2 }),
  /** After one edit of a published skill, which goes to its draft. */
  drafted: workingCopyVersion({ draftWrites: 1, skillWrites: 1 }),
  /** Another one that no read of this skill ever returned. */
  unread: workingCopyVersion({ draftWrites: 9, skillWrites: 9 }),
};
const conflict = {
  code: 409,
  response: {
    code: VERSION_CONFLICT_ERROR_CODE,
    message:
      "Skill changed while you were editing. Keep a copy of your edits, reload the latest version and reconcile the changes.",
  },
};
const editFixture = async ({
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
  const read = async (state: SkillState = "draft") => {
    const skill = await getSkill.handler(
      createTestHandlerContext<Parameters<typeof getSkill.handler>[0]>({
        ...context,
        query: { state },
      }),
    );
    ok("body" in skill);
    const { body, contentHash, copyVersion, updatedAt, resources } = skill;
    return await scopedDb(async (tx) => ({
      body,
      contentHash,
      copyVersion,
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
    copyVersion: COPY.first,
    updatedAt: start,
    targetId: resourceId,
    files: [target, sibling],
    revisions: [{ number: 1, body: original, contentHash: "0".repeat(64) }],
    events: [],
  };
  const saved = ({
    action = AUDIT_ACTION.UPDATE,
    added = [],
    body = original,
    file = target,
    changes,
  }: {
    action?: AuditAction;
    /** Files the write created, sorted after the seeded ones. */
    added?: (typeof target)[];
    body?: string;
    file?: typeof target;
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
      copyVersion: COPY.edited,
      updatedAt: next,
      files,
      revisions:
        body === original
          ? before.revisions
          : [{ number: 1, body, contentHash }],
      events: [{ userId, action, resourceId: skillId, changes }],
    };
  };
  /** Both states of a published skill, with what its history keeps. */
  const readStates = async () => {
    const { revisions, events } = await read("published");
    const shown = async (state: SkillState) => {
      const { body, copyVersion, updatedAt } = await read(state);
      return { body, copyVersion, updatedAt };
    };
    return {
      everyone: await shown("published"),
      editors: await shown("draft"),
      revisions: new Set(
        revisions.map(({ number, body }) => ({ number, body })),
      ),
      events: new Set(events),
    };
  };
  /** Saves new instructions of a published skill; answers their event. */
  const draftInstructions = async (body: string) => {
    const response = await updateSkill.handler(
      createTestHandlerContext<Parameters<typeof updateSkill.handler>[0]>({
        ...context,
        body: { body, expectedCopyVersion: COPY.first },
      }),
    );
    deepStrictEqual(response, {
      copyVersion: COPY.drafted,
      id: skillId,
      // The skill itself was not written, and it is dated ahead of the clock.
      updatedAt: start,
    });
    return {
      userId,
      action: AUDIT_ACTION.UPDATE,
      resourceId: skillId,
      changes: {
        body: { old: auditedSkillBody(original), new: auditedSkillBody(body) },
      },
    };
  };
  const readIds = async () =>
    await scopedDb(async (tx) => {
      const rows = await tx
        .select({ id: agentSkillResources.id })
        .from(agentSkillResources)
        .where(eq(agentSkillResources.skillId, skillId))
        .orderBy(agentSkillResources.path);
      return rows.map(({ id }) => id);
    });
  const seededIds = await readIds();
  return {
    beforeWithIds: { ...before, ids: seededIds },
    readWithIds: async () => ({ ...(await read()), ids: await readIds() }),
    seededIds,
    context,
    copy: COPY,
    draftInstructions,
    readStates,
    organizationId,
    skillId,
    resourceId,
    target,
    sibling,
    start,
    next,
    conflict,
    read,
    before,
    saved,
  };
};

/**
 * One skill of its author with two files. It starts unpublished, so an edit
 * writes the skill itself; edits of a published one go to its draft.
 */
export const withSkillEditWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof editFixture>>) => Promise<void>,
  use: SkillUse = NEW_SKILL_USE,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const seed = await seedSkillExportScaling(openClient().db, 2, {
      updatedAt: start,
      use,
    });
    try {
      await run(await editFixture(seed));
    } finally {
      await seed.cleanup();
    }
  });
