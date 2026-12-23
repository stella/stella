import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  LOOKUP_FORMAT_PREFERENCE,
  templateLookupFormats,
} from "@/api/db/schema";
import choose from "@/api/handlers/templates/lookup-formats/default/update";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  choose,
  "choosing another firm default leaves exactly one",
  async (verify, databaseUrl) => {
    await withLibraryActors(
      databaseUrl,
      async ({ db, context, organizationId }) => {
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

        const input = (formatId: typeof next.id) =>
          createTestHandlerContext<Parameters<typeof choose.handler>[0]>({
            ...context(
              "owner",
              new Request(
                "https://example.test/v1/templates/lookup-formats/default",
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
                  id: templateLookupFormats.id,
                  preference: templateLookupFormats.preference,
                })
                .from(templateLookupFormats)
                .where(
                  eq(templateLookupFormats.organizationId, organizationId),
                ),
            ),
          before: new Set([current, next]),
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
            { ...current, preference: LOOKUP_FORMAT_PREFERENCE.SAVED },
            { ...next, preference: LOOKUP_FORMAT_PREFERENCE.DEFAULT },
          ]),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
