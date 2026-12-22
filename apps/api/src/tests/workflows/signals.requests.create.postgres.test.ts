import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  SCOUT_KEY,
  SIGNAL_KIND,
  SIGNAL_KIND_ORIGIN,
  SIGNAL_SEVERITY,
  SIGNAL_STATUS,
  SUGGESTION_KIND,
} from "@stll/api-contract/signals";

import { auditLogs, signals, workspaces } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import create from "@/api/handlers/signals/requests/create";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedSignalId } from "@/api/lib/safe-id-boundaries";
import { withContactParties } from "@/api/tests/helpers/contact-parties";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  create,
  "a matter request retains the complete filing instructions beyond the inbox summary",
  async (verify, databaseUrl) => {
    await withContactParties(
      databaseUrl,
      async ({
        database,
        organizationId,
        userId,
        scopedDb,
        scope,
        matter: { id: workspaceId },
      }) => {
        const title = "Prepare the appeal bundle";
        const description =
          "Assemble the signed judgment, proof of service and the notice of appeal. Check each exhibit against the list of documents in the appeal notice. Number all pages consecutively and include a separate index identifying confidential exhibits. Return the draft bundle to counsel for review before filing. Keep the signed originals in the matter file.";
        const summary = description.slice(0, 280);
        const safeDb = createSafeDb(database, scope, organizationId, userId);
        const request = new Request(
          "https://example.test/v1/signals/requests",
          {
            method: "POST",
          },
        );
        const input = (matterId: typeof workspaceId) =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            safeDb,
            scopedDb,
            request,
            route: "/v1/signals/requests",
            audit: createAuditRecorder({
              organizationId,
              userId,
              workspaceId: null,
              request,
              server: null,
            }),
            memberRole: sessionMemberRole("owner"),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            body: v.parse(create.config.body, { title, description, matterId }),
            getWorkspaceAccess: async (id) =>
              await scopedDb(
                async (tx) =>
                  (
                    await tx
                      .select({ id: workspaces.id, status: workspaces.status })
                      .from(workspaces)
                      .where(
                        and(
                          eq(workspaces.organizationId, organizationId),
                          eq(workspaces.id, id),
                        ),
                      )
                  ).at(0) ?? null,
              ),
          });
        const kind = SIGNAL_KIND.REQUEST_SUBMITTED;
        const resourceType = AUDIT_RESOURCE_TYPE.SIGNAL;
        await verify({
          read: async () =>
            await scopedDb(async (tx) => ({
              saved: await tx
                .select({
                  id: signals.id,
                  title: signals.title,
                  author: signals.createdByUserId,
                  workspaceId: signals.workspaceId,
                  summary: signals.summary,
                  evidence: signals.evidence,
                })
                .from(signals)
                .where(
                  and(
                    eq(signals.organizationId, organizationId),
                    eq(signals.createdByUserId, userId),
                  ),
                ),
              audits: await tx
                .select({ id: auditLogs.resourceId, action: auditLogs.action })
                .from(auditLogs)
                .where(
                  and(
                    eq(auditLogs.organizationId, organizationId),
                    eq(auditLogs.resourceType, resourceType),
                  ),
                ),
            })),
          before: { saved: [], audits: [] },
          refused: input(createSafeId<"workspace">()),
          refusal: { code: 404, response: { message: "Matter not found" } },
          retry: input(workspaceId),
          seededIds: [],
          createdResponse: {
            idKey: "id",
            expected: (id) => ({
              id,
              workspaceId,
              workspaceName: "Review",
              workspaceColor: null,
              kind,
              origin: SIGNAL_KIND_ORIGIN[kind],
              scoutKey: SCOUT_KEY.MANUAL_REQUEST,
              severity: SIGNAL_SEVERITY.NOTICE,
              confidence: null,
              title,
              summary,
              subject: { type: "workspace", workspaceId },
              evidence: { kind, description, attachments: [] },
              suggestions: [
                {
                  kind: SUGGESTION_KIND.CREATE_TASK,
                  workspaceId,
                  name: title,
                  dueAt: null,
                },
                { kind: SUGGESTION_KIND.ASSIGN },
              ],
              status: SIGNAL_STATUS.NEW,
              snoozedUntil: null,
              assigneeUserId: null,
              assigneeUserName: null,
              assigneeUserImage: null,
              createdByUserId: userId,
              dismissReason: null,
              acceptedResult: null,
              resolvedAt: null,
            }),
            timestampFormat: "iso",
            readStoredTimestamps: async (id) =>
              await scopedDb(async (tx) => {
                const [row] = await tx
                  .select({
                    createdAt: signals.createdAt,
                    updatedAt: signals.updatedAt,
                  })
                  .from(signals)
                  .where(
                    and(
                      eq(signals.organizationId, organizationId),
                      eq(signals.id, brandPersistedSignalId(id)),
                    ),
                  );
                return row ?? panic("Missing saved request");
              }),
          },
          created: (id) => ({
            saved: [
              {
                id,
                title,
                author: userId,
                workspaceId,
                summary,
                evidence: { kind, description, attachments: [] },
              },
            ],
            audits: [{ id, action: AUDIT_ACTION.CREATE }],
          }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
