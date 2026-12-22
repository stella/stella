import duplicate from "@/api/handlers/entities/duplicate";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityTransfer } from "@/api/tests/helpers/entity-transfer-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  duplicate,
  "duplicating a document adds one copy of its current version and leaves the original's history alone",
  async (verify, databaseUrl) => {
    await withEntityTransfer(
      databaseUrl,
      async ({ input, read, source, neighbor, folder, userId, before }) => {
        const name = "Lease (copy)";
        const copyOf = (entityId: typeof source.id) =>
          createTestHandlerContext<Parameters<typeof duplicate.handler>[0]>({
            ...input(entityId),
            request: new Request(
              `https://example.test/v1/entities/${source.workspaceId}/duplicate`,
              { method: "POST" },
            ),
            route: "/v1/entities/:workspaceId/duplicate",
            body: { entityId, name },
          });
        const currentCells = [...before.history].filter(
          (row) => row.entityId === source.id && row.current,
        );
        await verify({
          read,
          before,
          refused: copyOf(createSafeId<"entity">()),
          refusal: { code: 404, response: { message: "Entity not found" } },
          retry: copyOf(source.id),
          seededIds: [source.id, neighbor.id, folder.id],
          createdResponse: {
            idKey: "entityId",
            expected: (entityId) => ({ entityId, fieldId: null, name }),
          },
          created: (id) => ({
            documents: new Set([...before.documents, { ...source, id, name }]),
            history: new Set([
              ...before.history,
              ...currentCells.map((row) => ({
                ...row,
                entityId: id,
                versionNumber: 1,
                label: null,
              })),
            ]),
            events: new Set([
              {
                action: AUDIT_ACTION.CREATE,
                resourceId: id,
                workspaceId: source.workspaceId,
                userId,
                changes: {
                  created: {
                    old: { sourceEntityId: source.id },
                    new: { kind: source.kind, name, parentId: null },
                  },
                },
              },
            ]),
          }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
