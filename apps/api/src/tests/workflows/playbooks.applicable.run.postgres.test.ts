import { spyOn } from "bun:test";
import { desc, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  auditLogs,
  documentTypes,
  playbookDefinitions,
  playbookDefinitionVersions,
  properties,
  propertyDependencies,
  waitingExtractionStarts,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import run from "@/api/handlers/playbooks/applicable/run";
import {
  AUDIT_ACTION,
  type AuditRecorder,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  PLAYBOOK_VERSION_SOURCE,
  type PlaybookPositions,
} from "@/api/lib/workflow/playbook-positions";
import { getRootWorkflowRunStateStore } from "@/api/lib/workflow/root-run-state-store";
import { withContactParties } from "@/api/tests/helpers/contact-parties";
import { extractionOrgSettings } from "@/api/tests/helpers/extraction-start-authority";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  run,
  "retrying a review after rollback restores the approved column despite a later edit to the playbook scope",
  async (verify, databaseUrl) => {
    await withContactParties(
      databaseUrl,
      async ({
        database,
        scope,
        scopedDb,
        organizationId,
        userId,
        matter: { id: workspaceId },
      }) => {
        const id = createSafeId<"playbookDefinition">();
        const sourceId = createSafeId<"property">();
        const fileId = createSafeId<"property">();
        const question = "When does the notice period end?";
        const positions = ({
          issue,
          prompt,
        }: {
          issue: string;
          prompt: string;
        }) =>
          ({
            version: 3,
            items: [
              {
                mode: "extract",
                sourceId,
                issue,
                enabled: true,
                ask: {
                  question: prompt,
                  content: { version: 1, type: "text" },
                },
              },
            ],
          }) as const satisfies PlaybookPositions;
        const name = "Lease review";
        const issue = "Notice period";
        await scopedDb(async (tx) => {
          await tx.insert(properties).values({
            id: fileId,
            workspaceId,
            name: "File",
            system: true,
            status: "fresh",
            content: { type: "file", version: 1 },
            tool: { type: "manual-input", version: 1 },
          });
          const documentTypeKey = "lease";
          await tx.insert(documentTypes).values({
            id: createSafeId<"documentType">(),
            organizationId,
            key: documentTypeKey,
            label: "Lease",
          });
          await tx.insert(playbookDefinitions).values({
            id,
            name,
            organizationId,
            positions: positions({
              issue: "Draft notice",
              prompt: "Who must sign the notice?",
            }),
            scope: { documentTypeKey },
          });
          await tx.insert(playbookDefinitionVersions).values({
            id: createSafeId<"playbookDefinitionVersion">(),
            playbookDefinitionId: id,
            name,
            organizationId,
            createdBy: userId,
            source: PLAYBOOK_VERSION_SOURCE.APPROVAL,
            version: 1,
            positions: positions({ issue, prompt: question }),
          });
        });
        const fault = { triggered: false };
        const request = new Request(
          "https://example.test/playbooks/applicable",
          { method: "POST" },
        );
        const record = createAuditRecorder({
          organizationId,
          workspaceId,
          userId,
          request,
          server: null,
        });
        const fail: AuditRecorder = async (tx, event) => {
          await record(tx, event);
          fault.triggered = true;
          throw new DatabaseError({ message: "Interrupted audit commit" });
        };
        const input = (audit: AuditRecorder) =>
          createTestHandlerContext<Parameters<typeof run.handler>[0]>({
            workspaceId,
            params: v.parse(run.config.params, { workspaceId }),
            request,
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole("owner"),
            // A review starts only where its extraction has a model.
            orgAIConfig: extractionOrgSettings.orgAIConfig,
            safeDb: createSafeDb(database, scope, organizationId, userId),
            scopedDb,
            audit,
          });
        // Another run already holds the matter, so the extraction is kept for later.
        const claim = spyOn(
          getRootWorkflowRunStateStore(),
          "tryClaim",
        ).mockResolvedValue(false);
        try {
          await verify({
            read: async () =>
              await scopedDb(async (tx) => {
                const events = await tx
                  .select({
                    action: auditLogs.action,
                    resourceId: auditLogs.resourceId,
                    userId: auditLogs.userId,
                  })
                  .from(auditLogs)
                  .where(eq(auditLogs.organizationId, organizationId))
                  // One transaction writes them all, so no time orders them.
                  .orderBy(desc(auditLogs.action));
                const waiting = await tx
                  .select({
                    id: waitingExtractionStarts.id,
                    userId: waitingExtractionStarts.requestedBy,
                  })
                  .from(waitingExtractionStarts)
                  .where(eq(waitingExtractionStarts.workspaceId, workspaceId));
                return {
                  columns: await tx
                    .select({
                      workspaceId: properties.workspaceId,
                      name: properties.name,
                      tool: properties.tool,
                      input: propertyDependencies.dependsOnPropertyId,
                      condition: propertyDependencies.condition,
                      status: properties.status,
                      sourceId: properties.playbookSourceId,
                      id: properties.playbookDefinitionId,
                    })
                    .from(properties)
                    .leftJoin(
                      propertyDependencies,
                      eq(propertyDependencies.propertyId, properties.id),
                    )
                    .where(eq(properties.playbookDefinitionId, id)),
                  events: events.map(({ resourceId, ...event }) => ({
                    ...event,
                    of: waiting.some(({ id: kept }) => kept === resourceId)
                      ? "waiting start"
                      : resourceId,
                  })),
                  waiting: waiting.map(({ userId: askedBy }) => askedBy),
                  claims: claim.mock.calls.map(([args]) => args.workspaceId),
                };
              }),
            before: { columns: [], events: [], waiting: [], claims: [] },
            refused: input(fail),
            refusal: {
              code: 500,
              response: {
                code: "internal_server_error",
                message: "Internal server error",
              },
              fault,
            },
            retry: input(record),
            success: {
              playbooksRun: 1,
              runPropertyCount: 1,
              documentRunCount: 0,
              refusals: [],
            },
            after: {
              columns: [
                {
                  workspaceId,
                  name: issue,
                  status: "stale",
                  sourceId,
                  id,
                  tool: {
                    version: 1,
                    type: "ai-model",
                    prompt: `${question}\n`,
                  },
                  input: fileId,
                  condition: null,
                },
              ],
              events: [
                { action: AUDIT_ACTION.EXECUTE, of: id, userId },
                { action: AUDIT_ACTION.CREATE, of: "waiting start", userId },
              ],
              waiting: [userId],
              claims: [workspaceId],
            },
          });
        } finally {
          claim.mockRestore();
          await scopedDb(
            async (tx) =>
              await tx
                .delete(propertyDependencies)
                .where(eq(propertyDependencies.workspaceId, workspaceId)),
          );
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
