import { ok } from "node:assert";
import * as v from "valibot";

import {
  ENTITY_PRIORITY,
  TASK_STATUS,
} from "@stll/api-contract/entity-options";

import createTask from "@/api/handlers/tasks/create";
import getTask from "@/api/handlers/tasks/get";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createTask,
  "correcting a document parent creates one assigned subtask visible in its parent task",
  async (verify, databaseUrl) => {
    await withTaskWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        documentId,
        writable,
        before,
        read,
      }) => {
        const taskId = writable.task.id;
        const url = `https://example.test/v1/tasks/${workspaceId}`;
        const name = "Review payment terms";
        const priority = ENTITY_PRIORITY.URGENT;
        const input = (parentId: SafeId<"entity">) =>
          createTestHandlerContext<Parameters<typeof createTask.handler>[0]>({
            ...context(
              new Request(url, { method: "PUT" }),
              "/v1/tasks/:workspaceId",
            ),
            params: { workspaceId },
            query: {},
            body: v.parse(createTask.config.body, {
              name,
              priority,
              parentId,
              assigneeIds: [userId],
            }),
          });
        await verify({
          read: async () => {
            const parent = await getTask.handler(
              createTestHandlerContext<Parameters<typeof getTask.handler>[0]>({
                ...context(
                  new Request(`${url}/${taskId}`),
                  "/v1/tasks/:workspaceId/:taskId",
                ),
                params: { workspaceId, taskId },
              }),
            );
            ok("children" in parent);
            const childId = parent.children.at(0)?.id;
            const state = await read();
            // The response omits generated version and assignment IDs.
            // Keep the entire seed and verify the child's version pointer.
            const child = [...state.entities].find(({ id }) => id === childId);
            return {
              ...state,
              entities: new Set(
                [...state.entities].map(({ id, currentVersionId, ...rest }) =>
                  id === childId
                    ? { id, ...rest }
                    : { id, currentVersionId, ...rest },
                ),
              ),
              versions: new Set(
                [...state.versions].map(({ id, ...version }) =>
                  version.entityId === childId
                    ? { ...version, current: child?.currentVersionId === id }
                    : { id, ...version },
                ),
              ),
              assignees: new Set(
                [...state.assignees].map(({ id, ...assignment }) =>
                  assignment.entityId === childId
                    ? assignment
                    : { id, ...assignment },
                ),
              ),
              children: parent.children.map((item) => ({
                id: item.id,
                name: item.name,
                status: item.status,
                priority: item.priority,
                users: item.assignees.map((assignment) => assignment.userId),
              })),
            };
          },
          before: { ...before, children: [] },
          refused: input(documentId),
          refusal: {
            code: 400,
            response: {
              message: "Subtasks must belong to a task, not a document",
            },
          },
          retry: () => input(taskId),
          replay: "stored-response",
          seededIds: Array.from(before.entities, ({ id }) => id),
          createdResponse: {
            idKey: "entityId",
            expected: (entityId) => ({ entityId }),
          },
          created: (id) => ({
            ...before,
            entities: new Set([
              ...before.entities,
              { id, kind: "task", readOnly: false },
            ]),
            versions: new Set([
              ...before.versions,
              { entityId: id, versionNumber: 1, current: true },
            ]),
            assignees: new Set([
              ...before.assignees,
              { entityId: id, userId, role: TASK_ASSIGNEE_ROLE.ASSIGNEE },
            ]),
            children: [
              { id, name, priority, status: TASK_STATUS.OPEN, users: [userId] },
            ],
            events: [{ action: AUDIT_ACTION.CREATE, resourceId: id, userId }],
          }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
