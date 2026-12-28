import { and, eq, inArray } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";

import { aiMemories, auditLogs, workspaces } from "@/api/db/schema";
import create from "@/api/handlers/memories/create";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
} from "@/api/lib/feature-access/registry";
import { createMemoryDedupIdentity } from "@/api/lib/memory/memory-dedup";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  memberSafeDb,
  memberScopedDb,
  membershipScopedDb,
} from "@/api/tests/helpers/application-role-db";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  create,
  "a member saves a fact in one matter once, beside the same words in another matter, and never in a matter they cannot open",
  async (verify, { testDb, ids }) => {
    const { orgA: organizationId, userA1: userId, wsA1, wsA2, wsB1 } = ids;
    const scope = { organizationId, workspaceIds: [wsA1, wsA2], userId };
    const safeDb = memberSafeDb(testDb, scope);
    const scopedDb = memberScopedDb(testDb, scope);
    const content = "Protistrana přijímá doručení jen datovou schránkou.";
    const kind = "fact";
    const neighbourId = createSafeId<"aiMemory">();

    const input = (workspaceId: typeof wsA1) => {
      const request = new Request("https://stella.test/v1/memories", {
        method: "POST",
      });
      return createTestHandlerContext<Parameters<typeof create.handler>[0]>({
        safeDb,
        scopedDb,
        request,
        audit: createAuditRecorder({
          organizationId,
          userId,
          workspaceId: null,
          request,
          server: null,
        }),
        memberRole: sessionMemberRole("member"),
        session: { activeOrganizationId: organizationId },
        user: { id: userId },
        featureAccessSnapshot: createFeatureAccessSnapshot({
          organizationId,
          userId,
          decisions: new Map([
            [
              AI_MEMORY_FEATURE_ID,
              decideFeatureAccess({
                registry: FEATURE_REGISTRY,
                featureId: AI_MEMORY_FEATURE_ID,
                organizationId,
                userId,
                membership: true,
                user: { email: "member@example.test", emailVerified: true },
                grants: {},
              }),
            ],
          ]),
        }),
        // Row security decides which matters the member can open.
        getAccessibleWorkspaces: async () =>
          await scopedDb(
            async (tx) =>
              await tx
                .select({ id: workspaces.id, status: workspaces.status })
                .from(workspaces),
          ),
        body: v.parse(create.config.body, {
          scope: "workspace",
          workspaceId,
          kind,
          content,
          language: "cs",
        }),
      });
    };

    // Read as the owner across both organizations, so a row filed under the
    // wrong tenant or matter is seen too.
    const read = async () => {
      const memories = await testDb
        .select({
          id: aiMemories.id,
          organizationId: aiMemories.organizationId,
          scope: aiMemories.scope,
          userId: aiMemories.userId,
          workspaceId: aiMemories.workspaceId,
          kind: aiMemories.kind,
          content: aiMemories.content,
          language: aiMemories.language,
          sourceDataWorkspaceIds: aiMemories.sourceDataWorkspaceIds,
          sourceMessageId: aiMemories.sourceMessageId,
          source: aiMemories.source,
          status: aiMemories.status,
          pinned: aiMemories.pinned,
          createdBy: aiMemories.createdBy,
        })
        .from(aiMemories)
        .where(eq(aiMemories.content, content));
      const audits = await testDb
        .select({
          organizationId: auditLogs.organizationId,
          workspaceId: auditLogs.workspaceId,
          userId: auditLogs.userId,
          action: auditLogs.action,
          resourceId: auditLogs.resourceId,
        })
        .from(auditLogs)
        .where(
          and(
            inArray(auditLogs.organizationId, [organizationId, ids.orgB]),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.AI_MEMORY),
          ),
        );
      return { memories: new Set(memories), audits };
    };

    const stored = {
      organizationId,
      scope: "workspace",
      userId: null,
      kind,
      content,
      sourceDataWorkspaceIds: [],
      sourceMessageId: null,
      source: "user",
      status: "active",
      pinned: false,
    } as const;
    const neighbour = {
      ...stored,
      id: neighbourId,
      workspaceId: wsA2,
      language: null,
      createdBy: ids.userA2,
    };
    await testDb.insert(aiMemories).values({
      ...neighbour,
      ...createMemoryDedupIdentity(neighbour),
    });
    const memoriesSeenBy = async (memberId: typeof userId) =>
      await membershipScopedDb(testDb, { organizationId, userId: memberId })(
        async (tx) =>
          await tx
            .select({ workspaceId: aiMemories.workspaceId })
            .from(aiMemories)
            .where(eq(aiMemories.content, content)),
      );

    try {
      await verify({
        read,
        before: { memories: new Set([neighbour]), audits: [] },
        refused: input(wsB1),
        refusal: { code: 404, response: { message: "Workspace not found" } },
        retry: input(wsA1),
        seededIds: [neighbourId],
        createdResponse: {
          idKey: "id",
          expected: (id) => ({ type: "created", id }),
        },
        created: (id) => ({
          memories: new Set([
            neighbour,
            {
              ...stored,
              id,
              workspaceId: wsA1,
              language: "cs",
              createdBy: userId,
            },
          ]),
          audits: [
            {
              organizationId,
              workspaceId: wsA1,
              userId,
              action: AUDIT_ACTION.CREATE,
              resourceId: id,
            },
          ],
        }),
      });

      // Saved again, it names the same memory and records nothing new.
      const saved = await read();
      const own = [...saved.memories].find((row) => row.workspaceId === wsA1);
      ok(own);
      deepStrictEqual(await create.handler(input(wsA1)), {
        type: "existing",
        id: own.id,
      });
      deepStrictEqual(await read(), saved);

      // A colleague outside the matter sees only their own matter's memory.
      deepStrictEqual(await memoriesSeenBy(ids.userA2), [
        { workspaceId: wsA2 },
      ]);
      deepStrictEqual(
        new Set(
          (await memoriesSeenBy(userId)).map(({ workspaceId }) => workspaceId),
        ),
        new Set([wsA1, wsA2]),
      );
    } finally {
      const removed = await testDb
        .delete(aiMemories)
        .where(eq(aiMemories.content, content))
        .returning({ id: aiMemories.id });
      await testDb.delete(auditLogs).where(
        inArray(
          auditLogs.resourceId,
          removed.map(({ id }) => id),
        ),
      );
    }
  },
);
