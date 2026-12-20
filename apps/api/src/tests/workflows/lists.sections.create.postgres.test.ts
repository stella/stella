import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { legalListSections } from "@/api/db/schema";
import createSection from "@/api/handlers/lists/sections/create";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withListWrites } from "@/api/tests/helpers/list-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createSection,
  "two concurrent sections cannot both take the last place in an active list",
  async (verify, databaseUrl) => {
    await withListWrites(
      databaseUrl,
      async ({ context, target, actorUserId, pending, read, before }) => {
        const { scopedDb, workspaceId } = context("owner");
        const sections = Array.from(
          { length: LIMITS.legalListSectionsPerList - 1 },
          (_, index) => ({
            id: createSafeId<"legalListSection">(),
            listId: target.id,
            workspaceId,
            name: `Schedule ${index + 1}`,
            position: String(index).padStart(4, "0"),
          }),
        );
        await scopedDb(async (tx) => {
          await tx.insert(legalListSections).values(sections);
        });
        const readState = async () => ({
          ...(await read()),
          sections: new Set(
            await scopedDb(
              async (tx) =>
                await tx
                  .select({
                    id: legalListSections.id,
                    listId: legalListSections.listId,
                    workspaceId: legalListSections.workspaceId,
                    name: legalListSections.name,
                    position: legalListSections.position,
                  })
                  .from(legalListSections)
                  .where(eq(legalListSections.workspaceId, workspaceId)),
            ),
          ),
        });
        const input = (name: string, compete?: () => Promise<unknown>) =>
          createTestHandlerContext<Parameters<typeof createSection.handler>[0]>(
            {
              ...context("owner", compete),
              request: new Request(
                `https://example.test/v1/lists/${workspaceId}/sections`,
                { method: "POST" },
              ),
              route: "/v1/lists/:workspaceId/sections",
              body: { listId: target.id, name, position: "closing" },
            },
          );
        const name = "Conditions precedent";
        await verify({
          read: readState,
          before: { ...before, sections: new Set(sections) },
          refused: {
            ...input(name),
            body: { listId: createSafeId<"legalList">(), name },
          },
          refusal: {
            code: 404,
            response: { message: "Active List not found" },
          },
          retry: input(
            name,
            async () => await createSection.handler(input("Warranties")),
          ),
          seededIds: sections.map(({ id }) => id),
          created: (id) => ({
            ...before,
            sections: new Set([
              ...sections,
              { id, listId: target.id, workspaceId, name, position: "closing" },
            ]),
            events: [
              {
                userId: actorUserId,
                resourceId: target.id,
                action: AUDIT_ACTION.UPDATE,
                changes: { section: { old: null, new: { id, name } } },
              },
            ],
          }),
        });
        const [competing] = await Promise.all(pending);
        deepStrictEqual(unwrapStatus(competing), {
          code: 400,
          value: { message: "List section limit reached" },
        });
      },
      "rename",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
