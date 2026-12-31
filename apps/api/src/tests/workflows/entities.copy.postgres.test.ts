import copy from "@/api/handlers/entities/copy";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withEntityTransfer } from "@/api/tests/helpers/entity-transfer-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  copy,
  "moving a document carries its version history to the selected folder and preserves a read-only sibling",
  async (verify, databaseUrl) => {
    await withEntityTransfer(
      databaseUrl,
      async ({
        input,
        read,
        source,
        neighbor,
        folder,
        movedHistory,
        userId,
        before,
      }) => {
        const move = (entityId: typeof source.id) =>
          createTestHandlerContext<Parameters<typeof copy.handler>[0]>(
            input(entityId),
          );
        const { name, kind } = source;
        await verify({
          read,
          before,
          refused: move(neighbor.id),
          refusal: {
            code: 409,
            response: { message: "Cannot move read-only entity" },
          },
          retry: move(source.id),
          seededIds: [source.id, neighbor.id, folder.id],
          createdResponse: {
            idKey: "entityId",
            expected: (entityId) => ({
              entityId,
              entityIds: [entityId],
              field: null,
              droppedColumns: [],
              droppedFiles: { count: 0, files: [] },
            }),
          },
          created: (id) => ({
            documents: new Set([
              neighbor,
              folder,
              {
                ...source,
                id,
                parentId: folder.id,
                workspaceId: folder.workspaceId,
              },
            ]),
            history: movedHistory(id),
            events: new Set([
              {
                action: AUDIT_ACTION.DELETE,
                resourceId: source.id,
                workspaceId: source.workspaceId,
                userId,
                changes: {
                  deleted: {
                    old: { kind, name },
                    new: { movedToWorkspaceId: folder.workspaceId },
                  },
                },
              },
              {
                action: AUDIT_ACTION.CREATE,
                resourceId: id,
                workspaceId: folder.workspaceId,
                userId,
                changes: {
                  created: {
                    old: {
                      sourceEntityId: source.id,
                      sourceWorkspaceId: source.workspaceId,
                    },
                    new: { kind, name, parentId: folder.id },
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
