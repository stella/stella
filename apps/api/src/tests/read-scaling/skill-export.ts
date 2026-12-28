import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import { agentSkillResources, agentSkills } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import exportSkill from "@/api/handlers/skills/export";
import archiveResources from "@/api/handlers/skills/resources/archive";
import applyChanges from "@/api/handlers/skills/resources/changes/create";
import downloadResource from "@/api/handlers/skills/resources/download";
import { isHttpStatusResponse } from "@/api/http/status";
import { workingCopyVersion } from "@/api/lib/agent-skills/copy-version";
import type { SkillUse } from "@/api/lib/agent-skills/skill-publication";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

/** One private skill holding `size` files, as its author exports it. */
export const seedSkillExportScaling = async (
  db: GatedTestDb,
  size: number,
  { updatedAt, use }: { updatedAt?: Date; use?: SkillUse } = {},
) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const email = `${userId}@example.test`;
  const skillId = createSafeId<"agentSkill">();
  const resourceId = createSafeId<"agentSkillResource">();
  const rlsDb = markRlsDatabase(db);
  const scopedDb = createScopedDb(rlsDb, [], organizationId, userId);
  const safeDb = createSafeDb(rlsDb, [], organizationId, userId);
  const recordAuditEvent = createBackgroundAuditRecorder({
    execution: {
      performer: { id: userId, type: "user" },
      trigger: { type: "user_dispatch", source: "action", userId },
    },
    organizationId,
    workspaceId: null,
    userId,
  });
  const cleanup = async () => {
    await deleteOrganizationsForTest(db, [organizationId]);
    await db.delete(user).where(eq(user.id, userId));
  };
  try {
    await db.insert(organization).values({
      id: organizationId,
      name: "Skill export fixture",
      slug: organizationId,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await db.insert(user).values({
      id: userId,
      name: "Skill exporter",
      email,
      emailVerified: true,
    });
    await recordNewOrganizationAccessState(db, {
      organizationId,
      now: new Date(),
    });
    await db.insert(member).values({
      id: Bun.randomUUIDv7(),
      userId,
      organizationId,
      role: "member",
      createdAt: new Date(),
    });
    const expectedCopyVersion = await scopedDb(async (tx) => {
      const [created] = await tx
        .insert(agentSkills)
        .values({
          body: "Read the references.",
          contentHash: "0".repeat(64),
          description: "Export scaling fixture.",
          id: skillId,
          metadata: {},
          name: "Export scaling",
          organizationId,
          origin: "authored",
          scope: "private",
          slug: "export-scaling",
          updatedAt,
          ...use,
          userId,
        })
        .returning({ skillWrites: agentSkills.copyWrites });
      await tx.insert(agentSkillResources).values(
        Array.from({ length: size }, (_, index) => ({
          id: index === 0 ? resourceId : createSafeId<"agentSkillResource">(),
          content: `Reference ${String(index)}\n`,
          organizationId,
          path: `references/ref-${String(index).padStart(4, "0")}.md`,
          sizeBytes: `Reference ${String(index)}\n`.length,
          skillId,
        })),
      );
      return workingCopyVersion({
        draftWrites: 0,
        skillWrites: created?.skillWrites ?? panic("Missing skill"),
      });
    });
    return {
      expectedCopyVersion,
      cleanup,
      resourceId,
      email,
      organizationId,
      recordAuditEvent,
      safeDb,
      scopedDb,
      skillId,
      userId,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
};

type SkillExportFixture = Awaited<ReturnType<typeof seedSkillExportScaling>>;

export const skillExportScalingScenarios = [
  {
    name: "selected skill files",
    definition: archiveResources,
    expectedRows: 1,
    // Reading one file by ID should cost the same as the skill grows.
    measure: async (fixture: SkillExportFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await archiveResources.handler(
          createTestHandlerContext<
            Parameters<typeof archiveResources.handler>[0]
          >({
            audit: fixture.recordAuditEvent,
            params: { skillId: fixture.skillId },
            body: { resourceIds: [fixture.resourceId] },
            query: { state: "published" },
            request: new Request(
              `https://example.test/v1/skills/${fixture.skillId}/resources/archive`,
              { method: "POST" },
            ),
            route: "/v1/skills/:skillId/resources/archive",
            safeDb: fixture.safeDb,
            scopedDb: fixture.scopedDb,
            session: { activeOrganizationId: fixture.organizationId },
            user: { email: fixture.email, id: fixture.userId },
          }),
        );
        if (!(response instanceof Response) || !response.ok) {
          panic("Skill file scaling requires a successful download");
        }
        const archive = await response.arrayBuffer();
        return {
          rows: 1,
          responseBytes: archive.byteLength,
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
        };
      }),
  },
  {
    name: "skill file download",
    definition: downloadResource,
    expectedRows: 1,
    // Reading one file by ID should cost the same as the skill grows.
    measure: async (fixture: SkillExportFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await downloadResource.handler(
          createTestHandlerContext<
            Parameters<typeof downloadResource.handler>[0]
          >({
            audit: fixture.recordAuditEvent,
            params: { skillId: fixture.skillId },
            query: { resourceId: fixture.resourceId },
            request: new Request(
              `https://example.test/v1/skills/${fixture.skillId}/resources/download?resourceId=${fixture.resourceId}`,
            ),
            route: "/v1/skills/:skillId/resources/download",
            safeDb: fixture.safeDb,
            scopedDb: fixture.scopedDb,
            session: { activeOrganizationId: fixture.organizationId },
            user: { email: fixture.email, id: fixture.userId },
          }),
        );
        if (!(response instanceof Response) || !response.ok) {
          panic("Skill file scaling requires a successful download");
        }
        const content = await response.text();
        if (content !== "Reference 0\n") {
          panic("Expected the addressed skill file");
        }
        return {
          rows: 1,
          responseBytes: Buffer.byteLength(content),
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
        };
      }),
  },
  {
    name: "skill archive export",
    definition: exportSkill,
    expectedRows: 1,
    // The archive grows with the files and is stored, never returned: the
    // response is one download grant and the reads are one skill and one
    // bounded file set, whatever the count.
    measure: async (fixture: SkillExportFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await exportSkill.handler(
          createTestHandlerContext<Parameters<typeof exportSkill.handler>[0]>({
            audit: fixture.recordAuditEvent,
            params: { skillId: fixture.skillId },
            query: { format: "zip", state: "published" },
            request: new Request(
              `https://example.test/v1/skills/${fixture.skillId}/export?format=zip`,
            ),
            route: "/v1/skills/:skillId/export",
            safeDb: fixture.safeDb,
            scopedDb: fixture.scopedDb,
            session: { activeOrganizationId: fixture.organizationId },
            user: { email: fixture.email, id: fixture.userId },
          }),
        );
        if (
          isHttpStatusResponse(response) ||
          response.download.fileName !== "export-scaling.zip"
        ) {
          panic("Skill export scaling requires a successful grant");
        }
        return {
          rows: 1,
          // Ignore fractional-second formatting in the expiry timestamp.
          responseBytes: Buffer.byteLength(
            JSON.stringify({
              ...response,
              download: {
                ...response.download,
                expiresAt: "",
              },
            }),
          ),
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
        };
      }),
  },
  {
    name: "apply skill file changes",
    definition: applyChanges,
    expectedRows: 1,
    measure: async (fixture: SkillExportFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const { skillId, expectedCopyVersion } = fixture;
        const path = "references/ref-0000.md";
        const response = await applyChanges.handler(
          createTestHandlerContext<Parameters<typeof applyChanges.handler>[0]>({
            audit: fixture.recordAuditEvent,
            memberRole: sessionMemberRole("member"),
            params: { skillId },
            body: {
              expectedCopyVersion,
              changes: [
                {
                  expectedCopyVersion,
                  path,
                  to: path,
                  content: "Revised notice.",
                },
              ],
            },
            request: new Request(
              `https://example.test/v1/skills/${skillId}/resources/changes`,
              { method: "POST" },
            ),
            route: "/v1/skills/:skillId/resources/changes",
            safeDb: fixture.safeDb,
            scopedDb: fixture.scopedDb,
            session: { activeOrganizationId: fixture.organizationId },
            user: { email: fixture.email, id: fixture.userId },
          }),
        );
        if (isHttpStatusResponse(response)) {
          panic("Expected an applied skill package");
        }
        return {
          rows: 1,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
        };
      }),
  },
];
