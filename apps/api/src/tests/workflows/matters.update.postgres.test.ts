import { ok } from "node:assert";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";

import { createSafeDb } from "@/api/db/scoped";
import getMatter from "@/api/handlers/workspaces/get";
import listMatters from "@/api/handlers/workspaces/list";
import updateMatter from "@/api/handlers/workspaces/update";
import { isHttpStatusResponse } from "@/api/http/status";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withContactParties } from "@/api/tests/helpers/contact-parties";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateMatter,
  "saving a new client and name after a stale assignment preserves matter visibility in both the list and detail",
  async (verify, databaseUrl) => {
    await withContactParties(
      databaseUrl,
      async ({
        database,
        organizationId,
        userId,
        client,
        party,
        scope,
        scopedDb,
        matter: other,
        sibling: target,
        read: readSaved,
        before: saved,
        repair,
      }) => {
        const workspaceId = target.id;
        const name = "Lease review";
        const context = () => ({
          safeDb: createSafeDb(database, scope, organizationId, userId),
          scopedDb,
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
          memberRole: sessionMemberRole("owner"),
        });
        const input = (expectedClientId: typeof client.id | null) => {
          const request = new Request(
            `https://example.test/v1/workspaces/${workspaceId}`,
            { method: "PATCH" },
          );
          return createTestHandlerContext<
            Parameters<typeof updateMatter.handler>[0]
          >({
            ...context(),
            request,
            workspaceId,
            params: { workspaceId },
            body: v.parse(updateMatter.config.body, {
              name,
              clientId: client.id,
              expectedClientId,
            }),
            audit: createAuditRecorder({
              organizationId,
              userId,
              workspaceId,
              request,
              server: null,
            }),
          });
        };
        const read = async () => {
          const detail = await getMatter.handler(
            createTestHandlerContext<Parameters<typeof getMatter.handler>[0]>({
              ...context(),
              workspaceId,
              params: { workspaceId },
              audit: NO_AUDIT,
            }),
          );
          const list = await listMatters.handler(
            createTestHandlerContext<Parameters<typeof listMatters.handler>[0]>(
              { ...context(), query: {}, audit: NO_AUDIT },
            ),
          );
          ok(!isHttpStatusResponse(detail));
          ok(!isHttpStatusResponse(list));
          const summary = (
            row: typeof detail | (typeof list.workspaces)[number],
          ) => ({
            id: row.id,
            name: row.name,
            reference: row.reference,
            clientId: row.clientId,
            client: row.client && {
              id: row.client.id,
              displayName: row.client.displayName,
            },
            visibility: row.visibility,
          });
          return {
            saved: await readSaved(),
            detail: summary(detail),
            list: new Set(list.workspaces.map(summary)),
          };
        };
        const untouched = {
          ...other,
          name: "Review",
          reference: other.id,
          client,
          visibility: MATTER_VISIBILITY.adminsAndAssigned,
        };
        const original = {
          ...target,
          name: "Review",
          reference: workspaceId,
          client: null,
          visibility: MATTER_VISIBILITY.assignedOnly,
        };
        const updated = { ...original, name, clientId: client.id, client };
        await verify({
          read,
          before: {
            saved,
            detail: original,
            list: new Set([original, untouched]),
          },
          refused: input(party.id),
          refusal: {
            code: 409,
            response: {
              code: API_VERSION_CONFLICT_ERROR_CODE,
              message:
                "Matter client has changed; refresh the matter before retrying",
            },
          },
          retry: input(null),
          success: {},
          after: {
            saved: {
              ...saved,
              matters: new Set([other, { ...target, clientId: client.id }]),
              repairs: new Set([{ kind: repair.kind, sourceId: workspaceId }]),
              events: [
                {
                  workspaceId,
                  userId,
                  action: AUDIT_ACTION.UPDATE,
                  resourceId: workspaceId,
                  resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
                },
              ],
            },
            detail: updated,
            list: new Set([updated, untouched]),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
