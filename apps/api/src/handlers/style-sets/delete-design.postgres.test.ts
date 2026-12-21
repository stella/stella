import { panic } from "better-result";
import { describe, test } from "bun:test";
import { eq, isNotNull } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";

import { organizationSettings, styleSets } from "@/api/db/schema";
import removeDesign from "@/api/handlers/organization-settings/document-designs/remove";
import saveDesign from "@/api/handlers/organization-settings/document-designs/save";
import remove from "@/api/handlers/style-sets/delete";
import { unwrapStatus } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { buildStyleSetKey } from "@/api/lib/style-sets";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!runPostgres)("document design references", () => {
  test("saving a document design blocks concurrent style deletion until the design is removed", async () => {
    await withOverlappingWrites(
      databaseUrl ?? panic("DATABASE_URL required"),
      async ({ db, organizationId, actorUserId, context, pending }) => {
        // The competing deletion starts at the design audit, after the style
        // lock. Provision settings first so creating them is not the first audit.
        await db
          .insert(organizationSettings)
          .values({
            id: createSafeId<"organizationSettings">(),
            organizationId,
          })
          .onConflictDoNothing();
        const styleSetId = createSafeId<"styleSet">();
        await db.insert(styleSets).values({
          id: styleSetId,
          organizationId,
          createdBy: actorUserId,
          name: "Lease",
          fileName: "Lease.docx",
          sizeBytes: 128,
          s3Key: buildStyleSetKey({ organizationId, styleSetId }),
        });
        const deletion = async () =>
          await remove.handler(
            createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
              ...context("owner"),
              params: { styleSetId },
            }),
          );
        const saved = await saveDesign.handler(
          createTestHandlerContext<Parameters<typeof saveDesign.handler>[0]>({
            ...context(
              "owner",
              deletion,
              new Request(
                "https://example.test/v1/organization-settings/document-designs",
                { method: "POST" },
              ),
            ),
            body: {
              name: "Lease pack",
              isDefault: true,
              options: {
                styleSetId,
                stationery: { type: "none" },
                body: "agreement",
                cover: false,
                contents: false,
                annex: false,
              },
            },
          }),
        );
        ok("id" in saved);
        const [blocked] = await Promise.all(pending);
        deepStrictEqual(unwrapStatus(blocked).code, 409);
        const read = async () =>
          await db
            .select({
              deleted: isNotNull(styleSets.deletedAt),
            })
            .from(styleSets)
            .where(eq(styleSets.id, styleSetId));
        deepStrictEqual(await read(), [{ deleted: false }]);
        const removed = await removeDesign.handler(
          createTestHandlerContext<Parameters<typeof removeDesign.handler>[0]>({
            ...context("owner"),
            body: { type: "design", id: saved.id },
          }),
        );
        deepStrictEqual(removed, { id: saved.id });
        deepStrictEqual(await deletion(), {});
        deepStrictEqual(await read(), [{ deleted: true }]);
      },
    );
  });
});
