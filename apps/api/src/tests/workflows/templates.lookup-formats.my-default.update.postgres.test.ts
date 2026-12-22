import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  LOOKUP_FORMAT_PREFERENCE,
  templateLookupFormats,
  templateLookupFormatUserDefaults,
} from "@/api/db/schema";
import choose from "@/api/handlers/templates/lookup-formats/my-default/update";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  choose,
  "choosing an own default leaves a colleague's choice alone",
  async (verify, databaseUrl) => {
    await withLibraryActors(
      databaseUrl,
      async ({ db, context, organizationId, actorUserId, internId }) => {
        const registry = "ares" as const;
        const current = {
          id: createSafeId<"templateLookupFormat">(),
          preference: LOOKUP_FORMAT_PREFERENCE.DEFAULT,
        };
        const next = {
          id: createSafeId<"templateLookupFormat">(),
          preference: LOOKUP_FORMAT_PREFERENCE.SAVED,
        };
        await db.insert(templateLookupFormats).values(
          [current, next].map((row) => ({
            ...row,
            organizationId,
            registry,
            name: "Short",
            format: "{name}",
          })),
        );
        const choice = (
          userId: typeof actorUserId,
          formatId: typeof next.id,
        ) => ({
          userId,
          formatId,
        });
        await db.insert(templateLookupFormatUserDefaults).values(
          [actorUserId, internId].map((userId) => ({
            ...choice(userId, current.id),
            organizationId,
            registry,
          })),
        );
        const input = (formatId: typeof next.id) =>
          createTestHandlerContext<Parameters<typeof choose.handler>[0]>({
            ...context(
              "owner",
              new Request(
                "https://example.test/v1/templates/lookup-formats/my-default",
                { method: "POST" },
              ),
            ),
            body: v.parse(choose.config.body, { registry, formatId }),
          });
        await verify({
          read: async () =>
            new Set(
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
          before: new Set([
            choice(actorUserId, current.id),
            choice(internId, current.id),
          ]),
          refused: input(createSafeId<"templateLookupFormat">()),
          refusal: {
            code: 404,
            response: {
              code: "template_lookup_format_not_found",
              message: "Saved format not found",
            },
          },
          retry: input(next.id),
          success: { success: true },
          after: new Set([
            choice(actorUserId, next.id),
            choice(internId, current.id),
          ]),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
