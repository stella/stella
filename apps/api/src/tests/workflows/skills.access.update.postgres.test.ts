import { expect } from "bun:test";

import { SKILL_ACCESS_ERROR } from "@stll/api-contract/skill-access";

import { safeDbFromScoped } from "@/api/db/safe-db";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import updateAccess from "@/api/handlers/skills/access/update";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillAccessWorkflow } from "@/api/tests/helpers/skill-access-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateAccess,
  "a member who administers a skill lowers a colleague to edit once, one who only reads it cannot, and the last Admin stays",
  async (verify, databaseUrl) => {
    await withSkillAccessWorkflow(
      databaseUrl,
      async ({
        organizationId,
        holder,
        race,
        skillId,
        firstAdminId,
        secondAdminId,
        readerId,
        colleagueId,
        personal,
        give: share,
        context,
        read,
        grant,
        everyone,
      }) => {
        const give = (
          ...[userId, granteeUserId, safeDb]: [
            typeof readerId,
            typeof readerId,
            Parameters<typeof context>[1]?,
          ]
        ) =>
          createTestHandlerContext<Parameters<typeof updateAccess.handler>[0]>({
            ...context(userId, safeDb),
            body: { ...personal(granteeUserId), tier: "edit" },
          });
        await share(colleagueId, "admin");
        const before = await read();
        expect(before).toEqual({
          grants: new Set([
            everyone,
            grant(firstAdminId, "admin"),
            grant(secondAdminId, "admin"),
            grant(colleagueId, "admin"),
          ]),
          events: [],
        });
        await verify({
          read,
          before,
          refused: give(readerId, colleagueId),
          refusal: {
            code: 403,
            response: {
              code: SKILL_ACCESS_ERROR.forbidden,
              message:
                "Only somebody who administers this skill changes who has access. Ask one of them, or an owner or admin of the organization.",
            },
          },
          retry: () => give(firstAdminId, colleagueId),
          replay: "same-success",
          success: { success: true },
          after: {
            grants: new Set([
              everyone,
              grant(firstAdminId, "admin"),
              grant(secondAdminId, "admin"),
              grant(colleagueId, "edit"),
            ]),
            events: [
              {
                userId: firstAdminId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: skillId,
                changes: { skillAccess: { old: "admin", new: "edit" } },
                metadata: {
                  ipAddress: null,
                  forwardedFor: null,
                  userAgent: null,
                  granteeType: "user",
                  granteeGroupId: null,
                  granteeUserId: colleagueId,
                },
              },
            ],
          },
        });

        // Each may give up their own administration, but not both at once.
        const response = await race(async ({ block }) => {
          await createScopedDb(
            markRlsDatabase(holder.db),
            [],
            organizationId,
            firstAdminId,
          )(async (tx) => {
            const first = await updateAccess.handler(
              give(
                firstAdminId,
                firstAdminId,
                safeDbFromScoped(async (run) => await run(tx)),
              ),
            );
            expect(unwrapStatus(first).value).toEqual({ success: true });
            await block(
              async () =>
                await updateAccess.handler(give(secondAdminId, secondAdminId)),
            );
          });
        });
        expect(unwrapStatus(response)).toMatchObject({
          code: 409,
          value: { code: SKILL_ACCESS_ERROR.lastAdmin },
        });
        const { grants, events } = await read();
        expect(grants).toEqual(
          new Set([
            everyone,
            grant(firstAdminId, "edit"),
            grant(secondAdminId, "admin"),
            grant(colleagueId, "edit"),
          ]),
        );
        expect(events).toHaveLength(2);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
