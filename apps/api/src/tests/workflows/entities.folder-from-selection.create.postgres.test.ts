import * as v from "valibot";

import createFolder from "@/api/handlers/entities/folder-from-selection/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { SEARCH_PROJECTION_KIND } from "@/api/lib/search/projection-repair-queue";
import { withSelection } from "@/api/tests/helpers/entity-selection-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createFolder,
  "a read-only selection rolls back the folder and retry moves each selected root once",
  async (verify, databaseUrl) => {
    await withSelection(databaseUrl, async (fixture) => {
      const {
        context,
        target,
        sibling,
        workspaceId,
        userId,
        before,
        read,
        folder,
        child,
        document,
        locked,
        tree,
        folders,
      } = fixture;
      const selected = [target.id, folder.id, target.id];
      const input = (entityIds: typeof selected) =>
        createTestHandlerContext<Parameters<typeof createFolder.handler>[0]>({
          ...context(
            new Request(
              `https://example.test/v1/entities/${workspaceId}/folder-from-selection`,
              { method: "POST" },
            ),
            "/v1/entities/:workspaceId/folder-from-selection",
          ),
          params: { workspaceId },
          query: {},
          body: v.parse(createFolder.config.body, {
            name: "  Bundle  ",
            parentId: null,
            entityIds,
          }),
        });
      const unchanged = { fields: before.fields, documents: before.entities };
      const name = "Bundle";
      await verify({
        read,
        before: {
          ...unchanged,
          tree: new Set(tree),
          folders: new Set(folders),
          versions: before.versions,
          eventCount: 0,
          events: new Set(),
          repairs: new Set(),
        },
        refused: input([...selected, sibling.id]),
        refusal: { code: 409, response: { message: "Entity is read-only" } },
        retry: () => input(selected),
        replay: "stored-response",
        seededIds: tree.map(({ id }) => id),
        createdResponse: {
          idKey: "entityId",
          expected: (entityId) => ({ entityId }),
        },
        created: (id) => ({
          ...unchanged,
          tree: new Set([
            locked,
            child,
            { ...folder, parentId: id },
            { ...document, parentId: id },
            { id, name, parentId: null, createdBy: userId },
          ]),
          folders: new Set([...folders, { id, readOnly: false }]),
          versions: new Set([
            ...before.versions,
            { entityId: id, versionNumber: 1, current: true },
          ]),
          eventCount: 3,
          events: new Set([
            {
              action: AUDIT_ACTION.CREATE,
              resourceId: id,
              userId,
              changes: {
                created: {
                  old: null,
                  new: { kind: "folder", name, parentId: null },
                },
              },
            },
            ...[target.id, folder.id].map((resourceId) => ({
              action: AUDIT_ACTION.UPDATE,
              resourceId,
              userId,
              changes: { parentId: { old: null, new: id } },
            })),
          ]),
          repairs: new Set([
            { kind: SEARCH_PROJECTION_KIND.entity, sourceId: id },
            { kind: SEARCH_PROJECTION_KIND.workspace, sourceId: workspaceId },
          ]),
        }),
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
