import { eq } from "drizzle-orm";

import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract";

import {
  auditLogs,
  clauses,
  clauseVersions,
  playbookDefinitions,
  playbookDefinitionVersions,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import restore from "@/api/handlers/playbooks/versions/restore";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  PLAYBOOK_VERSION_SOURCE,
  type PlaybookPositions,
} from "@/api/lib/workflow/playbook-positions";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  restore,
  "restoring a pinned playbook refuses missing wording and recovers an exact prior version as a draft",
  async (verify, { testDb, ids }) => {
    const { orgA: organizationId, userA1: userId, wsA1: workspaceId } = ids;
    const playbookId = createSafeId<"playbookDefinition">();
    const clauseId = createSafeId<"clause">();
    const sourceId = createSafeId<"property">();
    const pin = (clauseVersion: number): PlaybookPositions => ({
      version: 3,
      items: [
        {
          mode: "graded",
          issue: "Notice",
          severity: "high",
          sourceId,
          enabled: true,
          ask: { mode: "auto" },
          standard: {
            source: "tiers",
            tiers: {
              acceptable: {
                rules: [],
                ideal: { source: "clause", clauseId, clauseVersion },
              },
              fallback: { entries: [] },
              notAcceptable: { rules: [] },
            },
          },
        },
      ],
    });
    const approved = {
      name: "Current playbook",
      status: "approved" as const,
      positions: { version: 3, items: [] } satisfies PlaybookPositions,
      approvedAt: new Date("2026-03-16T08:30:00Z"),
      approvedBy: userId,
    };
    const versions = [
      { version: 1, name: "Original terms", positions: pin(1) },
      { version: 2, name: "Missing wording", positions: pin(3) },
    ];
    try {
      await testDb.insert(clauses).values({
        id: clauseId,
        organizationId,
        title: "Notice",
        body: [{ text: "Thirty days" }],
        currentVersion: 2,
        createdBy: userId,
      });
      await testDb.insert(clauseVersions).values(
        ["Ten days", "Thirty days"].map((text, index) => ({
          clauseId,
          organizationId,
          version: index + 1,
          body: [{ text }],
        })),
      );
      await testDb
        .insert(playbookDefinitions)
        .values({ ...approved, id: playbookId, organizationId });
      await testDb.insert(playbookDefinitionVersions).values(
        versions.map((row) => ({
          ...row,
          organizationId,
          playbookDefinitionId: playbookId,
          source: PLAYBOOK_VERSION_SOURCE.APPROVAL,
          createdBy: userId,
        })),
      );
      const input = (version: number) => {
        const request = new Request(
          `https://example.test/v1/playbooks/${playbookId}/versions/${String(version)}/restore`,
          { method: "POST" },
        );
        return createTestHandlerContext<Parameters<typeof restore.handler>[0]>({
          request,
          route: "/v1/playbooks/:playbookId/versions/:version/restore",
          params: { playbookId, version },
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
          getActiveWorkspaceIds: async () => [workspaceId],
          safeDb: createSafeDb(testDb, [workspaceId], organizationId, userId),
          scopedDb: createScopedDb(
            testDb,
            [workspaceId],
            organizationId,
            userId,
          ),
          audit: createAuditRecorder({
            organizationId,
            workspaceId: null,
            userId,
            request,
            server: null,
          }),
        });
      };
      await verify({
        read: async () => ({
          definitions: await testDb
            .select({
              name: playbookDefinitions.name,
              status: playbookDefinitions.status,
              positions: playbookDefinitions.positions,
              approvedAt: playbookDefinitions.approvedAt,
              approvedBy: playbookDefinitions.approvedBy,
            })
            .from(playbookDefinitions)
            .where(eq(playbookDefinitions.id, playbookId)),
          versions: await testDb
            .select({
              version: playbookDefinitionVersions.version,
              name: playbookDefinitionVersions.name,
              positions: playbookDefinitionVersions.positions,
            })
            .from(playbookDefinitionVersions)
            .where(
              eq(playbookDefinitionVersions.playbookDefinitionId, playbookId),
            )
            .orderBy(playbookDefinitionVersions.version),
          events: await testDb
            .select({ action: auditLogs.action, userId: auditLogs.userId })
            .from(auditLogs)
            .where(eq(auditLogs.resourceId, playbookId)),
        }),
        before: { definitions: [approved], versions, events: [] },
        refused: input(2),
        refusal: {
          code: 400,
          response: {
            code: API_VALIDATION_ERROR_CODE,
            message: "Referenced clause version not found in this organization",
          },
        },
        retry: input(1),
        success: { status: "draft" },
        after: {
          definitions: [
            {
              name: "Original terms",
              positions: pin(1),
              status: "draft",
              approvedAt: null,
              approvedBy: null,
            },
          ],
          versions,
          events: [{ action: AUDIT_ACTION.UPDATE, userId }],
        },
      });
    } finally {
      await testDb
        .delete(playbookDefinitions)
        .where(eq(playbookDefinitions.id, playbookId));
      await testDb.delete(clauses).where(eq(clauses.id, clauseId));
    }
  },
);
