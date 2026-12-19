import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import {
  auditLogs,
  LOOKUP_FORMAT_PREFERENCE,
  templateLookupFormats,
  templateLookupFormatUserDefaults,
} from "@/api/db/schema";
import removeFormat from "@/api/handlers/templates/lookup-formats/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  removeFormat,
  "removing a shared format clears both personal choices and keeps the firm default",
  async (verify, databaseUrl) => {
    await withLibraryActors(
      databaseUrl,
      async ({ db, context, organizationId, actorUserId, internId }) => {
        const registry = "ares" as const;
        const target = {
          id: createSafeId<"templateLookupFormat">(),
          name: "Short",
          preference: LOOKUP_FORMAT_PREFERENCE.SAVED,
        };
        const retained = {
          id: createSafeId<"templateLookupFormat">(),
          name: "Full",
          preference: LOOKUP_FORMAT_PREFERENCE.DEFAULT,
        };
        await db.insert(templateLookupFormats).values(
          [target, retained].map((row) => ({
            ...row,
            organizationId,
            registry,
            format: "{name}",
          })),
        );
        const choices = [actorUserId, internId].map((userId) => ({
          userId,
          formatId: target.id,
        }));
        await db
          .insert(templateLookupFormatUserDefaults)
          .values(choices.map((row) => ({ ...row, organizationId, registry })));
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<Parameters<typeof removeFormat.handler>[0]>({
            ...context(role),
            params: v.parse(removeFormat.config.params, {
              formatId: target.id,
            }),
          });
        const read = async () => ({
          formats: new Set(
            await db
              .select({
                id: templateLookupFormats.id,
                name: templateLookupFormats.name,
                preference: templateLookupFormats.preference,
              })
              .from(templateLookupFormats)
              .where(eq(templateLookupFormats.organizationId, organizationId)),
          ),
          choices: new Set(
            await db
              .select({
                userId: templateLookupFormatUserDefaults.userId,
                formatId: templateLookupFormatUserDefaults.formatId,
              })
              .from(templateLookupFormatUserDefaults)
              .where(
                eq(
                  templateLookupFormatUserDefaults.organizationId,
                  organizationId,
                ),
              ),
          ),
          events: await db
            .select({
              action: auditLogs.action,
              resourceId: auditLogs.resourceId,
              userId: auditLogs.userId,
            })
            .from(auditLogs)
            .where(
              and(
                eq(auditLogs.organizationId, organizationId),
                eq(
                  auditLogs.resourceType,
                  AUDIT_RESOURCE_TYPE.TEMPLATE_LOOKUP_FORMAT,
                ),
              ),
            ),
        });
        const after = {
          formats: new Set([retained]),
          choices: new Set(),
          events: [
            {
              action: AUDIT_ACTION.DELETE,
              resourceId: target.id,
              userId: actorUserId,
            },
          ],
        };
        await verify({
          read,
          before: {
            formats: new Set([target, retained]),
            choices: new Set(choices),
            events: [],
          },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: {},
          after,
        });
        deepStrictEqual(await removeFormat.handler(input("owner")), {});
        deepStrictEqual(await read(), after);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
