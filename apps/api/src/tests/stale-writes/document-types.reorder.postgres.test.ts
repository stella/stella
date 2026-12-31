import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { documentTypes } from "@/api/db/schema";
import reorder from "@/api/handlers/document-types/reorder";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { orderScenario } from "@/api/tests/helpers/order-stale-write";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  reorder,
  "document-types/reorder compares the original order while holding the rows",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(databaseUrl, async (fixture) => {
      const { database, context, organizationId } = fixture;
      const items = Array.from({ length: 6 }, (_, index) => {
        const name = `item${index}`;
        return {
          id: createSafeId<"documentType">(),
          sortOrder: index,
          organizationId,
          label: name,
          key: name,
        };
      });
      await database.insert(documentTypes).values(items);
      const rows = async () =>
        await database
          .select({ id: documentTypes.id, position: documentTypes.sortOrder })
          .from(documentTypes)
          .where(eq(documentTypes.organizationId, organizationId))
          .orderBy(documentTypes.sortOrder);
      await verify(
        orderScenario(
          fixture,
          items.at(0)?.id ?? panic("No item seeded"),
          rows,
          async ({ expectedOrder, ids }) =>
            await reorder.handler(
              createTestHandlerContext<Parameters<typeof reorder.handler>[0]>({
                ...context(
                  new Request(
                    "https://example.test/v1/document-types/reorder",
                    { method: "POST" },
                  ),
                  "/v1/document-types/reorder",
                ),
                body: v.parse(reorder.config.body, {
                  expectedOrder,
                  orderedIds: ids,
                }),
              }),
            ),
        ),
      );
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
