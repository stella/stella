import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { member, user } from "@/api/db/auth-schema";
import { workspaceMembers } from "@/api/db/schema";
import addMember from "@/api/handlers/workspaces/members/add";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withPostgresActor } from "@/api/tests/helpers/postgres-actor-workflow";
import { expectRefusals, FORBIDDEN } from "@/api/tests/helpers/rls-actors";
import { matterActor } from "@/api/tests/helpers/rls-matter-actor";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  addMember,
  "a colleague added twice under one key joins once, and the key opens no answer to a role that may not add",
  async (verify, databaseUrl) => {
    await withPostgresActor(databaseUrl, async (fixture) => {
      const { testDb } = fixture;
      const { context, organizationId, trailOf, workspaceId } =
        matterActor(fixture);
      const colleague = mintAuthProviderId<"user">();
      const outsider = mintAuthProviderId<"user">();
      const key = Bun.randomUUIDv7();
      const input = (
        added: SafeId<"user">,
        {
          key: sentKey,
          role = "owner",
        }: { key?: string; role?: "owner" | "intern" } = {},
      ) => {
        const sent = context({
          method: "PUT",
          route: "/v1/workspaces/:workspaceId/members",
        });
        if (sentKey !== undefined) {
          sent.request.headers.set("Idempotency-Key", sentKey);
        }
        return createTestHandlerContext<
          Parameters<typeof addMember.handler>[0]
        >({
          ...sent,
          memberRole: sessionMemberRole(role),
          params: { workspaceId },
          body: v.parse(addMember.config.body, { userId: added }),
        });
      };
      const read = async () => {
        const { events } = await trailOf([workspaceId]);
        return {
          members: new Set(
            await testDb
              .select({
                id: workspaceMembers.id,
                userId: workspaceMembers.userId,
              })
              .from(workspaceMembers)
              .where(eq(workspaceMembers.workspaceId, workspaceId)),
          ),
          events,
        };
      };
      try {
        await testDb.insert(user).values(
          [colleague, outsider].map((id) => ({
            id,
            name: "Colleague",
            email: `${id}@colleague.test`,
          })),
        );
        await testDb.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId: colleague,
          role: "member",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
        });
        const before = await read();
        await verify({
          read,
          before: { ...before, events: [] },
          refused: input(outsider, { key: Bun.randomUUIDv7() }),
          refusal: {
            code: 400,
            response: { message: "User is not a member of this organization" },
          },
          retry: () => input(colleague, { key }),
          replay: "stored-response",
          seededIds: [...before.members].map(({ id }) => id),
          createdResponse: {
            idKey: "id",
            expected: (id) => ({ id, userId: colleague }),
            readStoredTimestamps: async () => {
              const [row] = await testDb
                .select({ createdAt: workspaceMembers.createdAt })
                .from(workspaceMembers)
                .where(eq(workspaceMembers.userId, colleague));
              return row ?? panic("The colleague did not join");
            },
          },
          created: (id) => ({
            members: new Set([...before.members, { id, userId: colleague }]),
            events: [
              {
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
                resourceId: workspaceId,
              },
            ],
          }),
        });
        const alreadyMember = {
          code: 409,
          response: { message: "User is already a member of this workspace" },
        };
        await expectRefusals(addMember, read, [
          {
            input: input(colleague, { key, role: "intern" }),
            refusal: FORBIDDEN,
          },
          { input: input(colleague), refusal: alreadyMember },
          {
            input: input(colleague, { key: Bun.randomUUIDv7() }),
            refusal: alreadyMember,
          },
        ]);
      } finally {
        await testDb
          .delete(workspaceMembers)
          .where(eq(workspaceMembers.userId, colleague));
        await testDb.delete(member).where(eq(member.userId, colleague));
        for (const id of [colleague, outsider]) {
          await testDb.delete(user).where(eq(user.id, id));
        }
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
