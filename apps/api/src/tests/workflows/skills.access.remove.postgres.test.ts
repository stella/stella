import { expect } from "bun:test";

import { SKILL_ACCESS_ERROR } from "@stll/api-contract/skill-access";

import { safeDbFromScoped } from "@/api/db/safe-db";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import removeAccess from "@/api/handlers/skills/access/remove";
import updateAccess from "@/api/handlers/skills/access/update";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillAccessWorkflow } from "@/api/tests/helpers/skill-access-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  removeAccess,
  "a member who administers a skill takes a colleague's grant once, one who only reads it cannot, and the last Admin stays",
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
        context,
        read,
        grant,
        everyone,
      }) => {
        const give = async (
          granteeUserId: typeof readerId,
          tier: "edit" | "admin",
        ) =>
          await updateAccess.handler(
            createTestHandlerContext<
              Parameters<typeof updateAccess.handler>[0]
            >({
              ...context(secondAdminId),
              audit: auditRecorderDouble(),
              body: { ...personal(granteeUserId), tier },
            }),
          );
        const take = (
          ...[userId, granteeUserId, safeDb]: [
            typeof readerId,
            typeof readerId,
            Parameters<typeof context>[1]?,
          ]
        ) =>
          createTestHandlerContext<Parameters<typeof removeAccess.handler>[0]>({
            ...context(userId, safeDb),
            body: personal(granteeUserId),
          });
        await give(colleagueId, "edit");
        const before = await read();
        const kept = new Set([
          everyone,
          grant(firstAdminId, "admin"),
          grant(secondAdminId, "admin"),
        ]);
        expect(before).toEqual({
          grants: new Set([...kept, grant(colleagueId, "edit")]),
          events: [],
        });
        await verify({
          read,
          before,
          refused: take(readerId, colleagueId),
          refusal: {
            code: 403,
            response: {
              code: SKILL_ACCESS_ERROR.forbidden,
              message:
                "Only somebody who administers this skill changes who has access. Ask one of them, or an owner or admin of the organization.",
            },
          },
          retry: () => take(firstAdminId, colleagueId),
          replay: "same-success",
          success: { success: true },
          after: {
            grants: kept,
            events: [
              {
                userId: firstAdminId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: skillId,
                changes: { skillAccess: { old: "edit", new: null } },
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
            const first = await removeAccess.handler(
              take(
                firstAdminId,
                firstAdminId,
                safeDbFromScoped(async (run) => await run(tx)),
              ),
            );
            expect(unwrapStatus(first).value).toEqual({ success: true });
            await block(
              async () =>
                await removeAccess.handler(take(secondAdminId, secondAdminId)),
            );
          });
        });
        expect(unwrapStatus(response)).toMatchObject({
          code: 409,
          value: { code: SKILL_ACCESS_ERROR.lastAdmin },
        });
        const { grants, events } = await read();
        expect(grants).toEqual(
          new Set([everyone, grant(secondAdminId, "admin")]),
        );
        expect(events).toHaveLength(2);

        // Whoever loses their administration while waiting changes nothing.
        await give(firstAdminId, "admin");
        await give(colleagueId, "edit");
        const late = await race(async ({ block }) => {
          await createScopedDb(
            markRlsDatabase(holder.db),
            [],
            organizationId,
            secondAdminId,
          )(async (tx) => {
            await removeAccess.handler(
              take(
                secondAdminId,
                firstAdminId,
                safeDbFromScoped(async (run) => await run(tx)),
              ),
            );
            await block(
              async () =>
                await removeAccess.handler(take(firstAdminId, colleagueId)),
            );
          });
        });
        expect(unwrapStatus(late)).toMatchObject({
          code: 403,
          value: { code: SKILL_ACCESS_ERROR.forbidden },
        });
        const settled = await read();
        expect(settled.grants).toEqual(
          new Set([
            everyone,
            grant(secondAdminId, "admin"),
            grant(colleagueId, "edit"),
          ]),
        );
        expect(settled.events).toHaveLength(3);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
