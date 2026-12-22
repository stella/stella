import * as v from "valibot";

import createEntry from "@/api/handlers/workspaces/anonymization-allowlist/create";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withAnonymizationWorkflow } from "@/api/tests/helpers/anonymization-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createEntry,
  "an outside collaborator cannot add an exception, and an owner's exception covers one document only",
  async (verify, databaseUrl) => {
    await withAnonymizationWorkflow(
      databaseUrl,
      async ({ read, before, context, workspaceId, target, countsEvent }) => {
        const seeded = new Set([...before.entries].map(({ id }) => id));
        const add = (role: "external" | "owner") =>
          createTestHandlerContext<Parameters<typeof createEntry.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/workspaces/${workspaceId}/anonymization-allowlist`,
                { method: "PUT" },
              ),
              "/v1/workspaces/:workspaceId/anonymization-allowlist",
            ),
            memberRole: sessionMemberRole(role),
            params: { workspaceId },
            body: v.parse(createEntry.config.body, {
              canonical: " Exhibit ",
              label: "ORG",
              scope: "document",
              entityId: target.id,
            }),
          });
        await verify({
          read: async () => {
            const state = await read();
            return {
              ...state,
              entries: new Set(
                [...state.entries].map(({ id, ...row }) =>
                  seeded.has(id) ? { ...row, id } : row,
                ),
              ),
            };
          },
          before,
          refused: add("external"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: () => add("owner"),
          replay: "stored-response",
          success: { inserted: 1 },
          after: {
            ...before,
            entries: new Set([
              ...before.entries,
              {
                canonical: "Exhibit",
                label: "ORG",
                entityId: target.id,
                workspaceId,
              },
            ]),
            events: [
              countsEvent({
                field: "anonymizationAllowlist",
                addedCount: 1,
                deletedCount: 0,
              }),
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
