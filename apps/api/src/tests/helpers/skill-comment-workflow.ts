import { panic } from "better-result";
import { expect } from "bun:test";
import { and, eq, isNotNull } from "drizzle-orm";

import { member } from "@/api/db/auth-schema";
import { safeDbFromScoped } from "@/api/db/safe-db";
import { agentSkillComments, agentSkills, auditLogs } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import deleteSkillComment from "@/api/handlers/skills/comments/delete";
import { unwrapStatus } from "@/api/http/status";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import {
  type GatedTestClientScope,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

const seedComments = async ({ openClient }: GatedTestClientScope) => {
  const { db, sql } = openClient();
  const {
    organizationId,
    actorUserId: ownerId,
    targetMemberId,
    cleanup,
  } = await seedMemberBillingScaling(db, 3);
  const database = markRlsDatabase(db);
  const scope = createScopedDb(database, [], organizationId, ownerId);
  const skillId = createSafeId<"agentSkill">();
  const commentId = createSafeId<"agentSkillComment">();
  const peerId = createSafeId<"agentSkillComment">();
  const { memberId, authorId } = await scope(async (tx) => {
    const members = await tx
      .select({ id: member.id, userId: member.userId })
      .from(member)
      .where(eq(member.organizationId, organizationId));
    const row = members.find((person) => person.id === targetMemberId);
    const author = members.find(
      (person) => person.id !== targetMemberId && person.userId !== ownerId,
    );
    if (!row || !author) {
      return panic("Missing skill reviewer");
    }
    await tx.insert(agentSkills).values({
      id: skillId,
      organizationId,
      userId: ownerId,
      scope: "team",
      origin: "authored",
      slug: `review-${skillId}`,
      name: "Review",
      description: "Review clauses",
      metadata: {},
      contentHash: "0".repeat(64),
      body: "Team body",
      enabled: true,
    });
    const revision = await loadLatestSkillRevision(tx, {
      skillId,
      organizationId,
    });
    if (!revision) {
      return panic("Expected an initial skill revision");
    }
    const anchor = {
      organizationId,
      skillId,
      revisionId: revision.id,
      rangeStart: 0,
      rangeEnd: 4,
      anchorText: "Team",
    };
    await tx.insert(agentSkillComments).values([
      { ...anchor, id: commentId, authorId: author.userId, body: "First" },
      { ...anchor, id: peerId, authorId: row.userId, body: "Second" },
    ]);
    return {
      memberId: brandPersistedUserId(row.userId),
      authorId: brandPersistedUserId(author.userId),
    };
  });
  const context = (userId: typeof memberId, id = commentId) => ({
    safeDb: createSafeDb(database, [], organizationId, userId),
    scopedDb: NO_DB,
    audit: createAuditRecorder({
      organizationId,
      workspaceId: null,
      userId,
      request: new Request("https://example.test/skill-comment"),
      server: null,
    }),
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
    memberRole: sessionMemberRole(userId === ownerId ? "owner" : "member"),
    params: { skillId, commentId: id },
  });
  const read = async () =>
    await scope(async (tx) => {
      const rows = await tx
        .select({
          id: agentSkillComments.id,
          author: agentSkillComments.authorId,
          resolved: isNotNull(agentSkillComments.resolvedAt),
          resolvedBy: agentSkillComments.resolvedBy,
        })
        .from(agentSkillComments)
        .where(
          and(
            eq(agentSkillComments.organizationId, organizationId),
            eq(agentSkillComments.skillId, skillId),
          ),
        );
      return {
        comments: Object.fromEntries(
          rows.map(({ id, ...comment }) => [id, comment]),
        ),
        events: await tx
          .select({
            userId: auditLogs.userId,
            action: auditLogs.action,
            resourceId: auditLogs.resourceId,
          })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.organizationId, organizationId),
              eq(
                auditLogs.resourceType,
                AUDIT_RESOURCE_TYPE.AGENT_SKILL_COMMENT,
              ),
            ),
          )
          .orderBy(auditLogs.createdAt, auditLogs.id),
      };
    });
  const raceDeletion = async (
    compete: (input: ReturnType<typeof context>) => Promise<unknown>,
  ) => {
    const before = await read();
    const holder = openClient();
    const observer = openClient().sql;
    const [holding] = await holder.sql<
      { pid: number }[]
    >`SELECT pg_backend_pid() AS pid`;
    const [waiting] = await sql<
      { pid: number }[]
    >`SELECT pg_backend_pid() AS pid`;
    if (!holding || !waiting) {
      panic("Missing skill comment backend");
    }
    const race = await createScopedDb(
      markRlsDatabase(holder.db),
      [],
      organizationId,
      memberId,
    )(async (tx) => {
      const result = await deleteSkillComment.handler(
        createTestHandlerContext<
          Parameters<typeof deleteSkillComment.handler>[0]
        >({
          ...context(memberId, peerId),
          safeDb: safeDbFromScoped(async (run) => await run(tx)),
        }),
      );
      expect(unwrapStatus(result).value).toEqual({ ok: true });
      // Release the author's transaction only after the manager's write
      // reaches the same row.
      const pending = compete(context(ownerId, peerId));
      await waitForBlockedPid(observer, {
        holdingPid: holding.pid,
        waitingPid: waiting.pid,
      });
      return { pending };
    });
    expect(unwrapStatus(await race.pending)).toEqual({
      code: 404,
      value: { message: "Comment not found" },
    });
    const after = await read();
    expect(after.comments).toEqual(
      Object.fromEntries(
        Object.entries(before.comments).filter(([id]) => id !== peerId),
      ),
    );
    expect(after.events).toHaveLength(before.events.length + 1);
    expect(after.events.filter((event) => event.resourceId === peerId)).toEqual(
      [{ userId: memberId, action: AUDIT_ACTION.DELETE, resourceId: peerId }],
    );
  };
  return {
    cleanup,
    read,
    commentId,
    peerId,
    memberId,
    authorId,
    ownerId,
    context,
    raceDeletion,
  };
};

export const withSkillCommentWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedComments>>) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async (clients) => {
    const fixture = await seedComments(clients);
    try {
      await run(fixture);
    } finally {
      await fixture.cleanup();
    }
  });
