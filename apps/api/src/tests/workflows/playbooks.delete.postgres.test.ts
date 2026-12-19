import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import {
  playbookDefinitions,
  playbookDefinitionVersions,
  properties,
} from "@/api/db/schema";
import deletePlaybookDefinition from "@/api/handlers/playbooks/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  PLAYBOOK_VERSION_SOURCE,
  type PlaybookPositions,
} from "@/api/lib/workflow/playbook-positions";
import { withDefinitionWorkflow } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deletePlaybookDefinition,
  "only one authorized delete removes a playbook and its versions, keeping the materialized column",
  async (verify, databaseUrl) => {
    await withDefinitionWorkflow(
      databaseUrl,
      async ({
        db,
        organizationId,
        actorUserId,
        workspaceId,
        context,
        events,
      }) => {
        const id = createSafeId<"playbookDefinition">();
        const siblingId = createSafeId<"playbookDefinition">();
        const sourceId = createSafeId<"property">();
        const question = "What is the notice period?";
        const content = { version: 1, type: "text" } as const;
        const positions = {
          version: 3,
          items: [
            {
              mode: "extract",
              sourceId,
              issue: "Notice period",
              enabled: true,
              ask: { question, content },
            },
          ],
        } as const satisfies PlaybookPositions;
        const target = { id, name: "Lease review" };
        const sibling = { id: siblingId, name: "License review" };
        await db.insert(playbookDefinitions).values([
          {
            ...target,
            organizationId,
            positions,
            status: "approved",
            approvedBy: actorUserId,
            approvedAt: new Date("2026-01-02T12:15:00Z"),
          },
          { ...sibling, organizationId, positions },
        ]);
        const version = {
          id: createSafeId<"playbookDefinitionVersion">(),
          playbookDefinitionId: id,
          version: 1,
          source: PLAYBOOK_VERSION_SOURCE.APPROVAL,
        };
        await db.insert(playbookDefinitionVersions).values({
          ...version,
          organizationId,
          positions,
          name: target.name,
          createdBy: actorUserId,
        });
        const column = {
          id: createSafeId<"property">(),
          playbookDefinitionId: id,
          playbookSourceId: sourceId,
          name: "Notice period",
          content,
          tool: { version: 1, type: "ai-model", prompt: question },
        } as const;
        await db
          .insert(properties)
          .values({ ...column, workspaceId, status: "stale" });
        const input = (
          role: "intern" | "owner",
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<
            Parameters<typeof deletePlaybookDefinition.handler>[0]
          >({
            ...context(role, compete),
            params: v.parse(deletePlaybookDefinition.config.params, {
              playbookId: id,
            }),
          });
        const read = async () => {
          const audits = await events();
          const definitions = await db
            .select({
              id: playbookDefinitions.id,
              name: playbookDefinitions.name,
            })
            .from(playbookDefinitions)
            .where(eq(playbookDefinitions.organizationId, organizationId));
          return {
            definitions: Object.fromEntries(
              definitions.map((row) => [row.id, row]),
            ),
            versions: await db
              .select({
                id: playbookDefinitionVersions.id,
                playbookDefinitionId:
                  playbookDefinitionVersions.playbookDefinitionId,
                version: playbookDefinitionVersions.version,
                source: playbookDefinitionVersions.source,
              })
              .from(playbookDefinitionVersions)
              .where(
                eq(playbookDefinitionVersions.organizationId, organizationId),
              ),
            columns: await db
              .select({
                id: properties.id,
                playbookDefinitionId: properties.playbookDefinitionId,
                playbookSourceId: properties.playbookSourceId,
                name: properties.name,
                content: properties.content,
                tool: properties.tool,
              })
              .from(properties)
              .where(eq(properties.workspaceId, workspaceId)),
            audits,
          };
        };
        const before = {
          definitions: { [id]: target, [siblingId]: sibling },
          versions: [version],
          columns: [column],
          audits: [],
        };
        deepStrictEqual(await read(), before);
        const scenario = {
          read,
          before,
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input(
            "owner",
            async () => await deletePlaybookDefinition.handler(input("owner")),
          ),
          success: {},
          after: {
            definitions: { [siblingId]: sibling },
            versions: [],
            columns: [{ ...column, playbookDefinitionId: null }],
            audits: [
              {
                userId: actorUserId,
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.PLAYBOOK,
                resourceId: id,
              },
            ],
          },
        };
        await verify(scenario);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
