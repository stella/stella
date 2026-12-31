import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { auditLogs, contacts } from "@/api/db/schema";
import update from "@/api/handlers/contacts/update";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  update,
  "a contact edit preserves a newer name",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ scopedDb, organizationId, context }) => {
        const contactId = createSafeId<"contact">();
        await scopedDb(
          async (tx) =>
            await tx.insert(contacts).values({
              id: contactId,
              organizationId,
              type: "organization",
              displayName: "Original",
            }),
        );
        const read = async () =>
          await scopedDb(
            async (tx) =>
              (
                await tx
                  .select()
                  .from(contacts)
                  .where(eq(contacts.id, contactId))
              ).at(0) ?? panic("Missing contact"),
          );
        await verify({
          read,
          countWrites: async () =>
            await scopedDb(
              async (tx) =>
                await tx.$count(auditLogs, eq(auditLogs.resourceId, contactId)),
            ),
          open: async () => (await read()).updatedAt.toISOString(),
          write: async (displayName, expectedUpdatedAt) =>
            await update.handler(
              createTestHandlerContext<Parameters<typeof update.handler>[0]>({
                ...context(
                  new Request("https://example.test/contact", {
                    method: "POST",
                  }),
                  "/v1/contacts/:contactId",
                ),
                params: { contactId },
                body: { displayName, expectedUpdatedAt },
              }),
            ),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
