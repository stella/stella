import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  SCOUT_KEY,
  SIGNAL_KIND,
  SIGNAL_KIND_ORIGIN,
  SIGNAL_SEVERITY,
  SIGNAL_STATUS,
  SUGGESTION_KIND,
} from "@stll/api-contract/signals";

import { auditLogs, signals } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import create from "@/api/handlers/signals/requests/create";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedSignalId } from "@/api/lib/safe-id-boundaries";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

testWriteWorkflow(
  create,
  "a corrected inbox request saves one signal and its creation event",
  async (verify) => {
    const { testDb, ids } = await getRlsFixture();
    try {
      const organizationId = ids.orgA;
      const userId = ids.userAdmin;
      const title = "Review the filing";
      const description = "Prepare the court copy.";
      const safeDb = createSafeDb(testDb, [], organizationId, userId);
      const scopedDb = createScopedDb(testDb, [], organizationId, userId);
      const request = new Request("https://example.test/v1/signals/requests", {
        method: "POST",
      });
      const input = (matterId: typeof ids.wsB1 | null) =>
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
          body: { title, description, matterId },
          getWorkspaceAccess: async () => null,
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
        refused: input(ids.wsB1),
        refusal: { code: 404, response: { message: "Matter not found" } },
        retry: input(null),
        seededIds: [],
        createdResponse: {
          idKey: "id",
          expected: (id) => ({
            id,
            workspaceId: null,
            workspaceName: null,
            workspaceColor: null,
            kind,
            origin: SIGNAL_KIND_ORIGIN[kind],
            scoutKey: SCOUT_KEY.MANUAL_REQUEST,
            severity: SIGNAL_SEVERITY.NOTICE,
            confidence: null,
            title,
            summary: description,
            subject: { type: "none" },
            evidence: { kind, description, attachments: [] },
            suggestions: [
              { kind: SUGGESTION_KIND.PROMOTE_TO_WORKSPACE },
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
          saved: [{ id, title, author: userId }],
          audits: [{ id, action: AUDIT_ACTION.CREATE }],
        }),
      });
    } finally {
      await releaseRlsFixture();
    }
  },
);
