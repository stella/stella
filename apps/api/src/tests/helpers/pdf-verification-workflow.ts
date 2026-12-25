import { panic } from "better-result";
import { spyOn } from "bun:test";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { withTestConfig } from "@stll/test-state";

import { legalListVerificationRuns } from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import type create from "@/api/handlers/lists/verifications/create";
import { toSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import * as queue from "@/api/lib/lists/verification/run-queue";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { wireOrgAIConfig } from "@/api/tests/helpers/provider-wire-contract";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const context = (
  tx: unknown,
  options?: Parameters<typeof createScopedDbMock>[1],
) => ({
  ...createScopedDbMock(tx, {
    ...options,
    featureAccess: {
      identity: { email: "member@example.test", emailVerified: true },
    },
  }),
  user: { id: toSafeId<"user">("user_a"), email: "member@example.test" },
  session: { activeOrganizationId: toSafeId<"organization">("org_a") },
  workspaceId: toSafeId<"workspace">("workspace_a"),
  memberRole: sessionMemberRole("owner"),
  getOrgAISettings: createTestOrgAISettingsGetter(),
  request: new Request("https://example.test/lists"),
  route: "/lists",
  set: { headers: {} },
});

type VerificationPdfCheck = (fixture: {
  input: (to: number) => Parameters<typeof create.handler>[0];
  body: { entityId: string; fileFieldId: string };
  lines: string[];
  read: () => Promise<unknown>;
}) => Promise<void>;

const checkVerificationPdf = async (check: VerificationPdfCheck) => {
  const fileId = Bun.randomUUIDv7();
  const pdf = new PdfFixture();
  const lines = [
    "1. The buyer paid the deposit.",
    "2. The seller transferred the property.",
    "3. The parties signed the deed.",
  ];
  const page = pdf.addPage();
  for (const [index, text] of lines.entries()) {
    page.drawText(text, { x: 50, y: 700 - index * 45, size: 12 });
  }
  const bytes = pdf.bytes();
  const saved: unknown[] = [];
  const audits: string[] = [];
  const body = {
    listId: toSafeId<"legalList">("01900000-0000-7000-8000-000000000001"),
    entityId: toSafeId<"entity">("01900000-0000-7000-8000-000000000002"),
    fileFieldId: toSafeId<"field">("01900000-0000-7000-8000-000000000003"),
  };
  const tx = {
    query: {
      entities: {
        findFirst: async () => ({
          currentVersion: {
            id: toSafeId<"entityVersion">(
              "01900000-0000-7000-8000-000000000004",
            ),
            fields: [
              {
                id: body.fileFieldId,
                content: {
                  type: "file",
                  mimeType: PDF_MIME_TYPE,
                  pdfFileId: null,
                  encrypted: false,
                  id: fileId,
                  sizeBytes: bytes.length,
                  sha256Hex: "a".repeat(64),
                },
              },
            ],
          },
        }),
      },
      legalLists: { findFirst: async () => ({ id: body.listId }) },
    },
    select: (selection: Record<string, unknown>) => {
      const query = {
        innerJoin: () => query,
        leftJoin: () => query,
        where: () => query,
        orderBy: () => query,
        as: () => ({}),
        limit: async () =>
          "email" in selection
            ? [{ email: "member@example.test", emailVerified: true }]
            : [],
      };
      return { from: () => query };
    },

    insert: (table: unknown) => ({
      values: (row: typeof legalListVerificationRuns.$inferInsert) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            if (table !== legalListVerificationRuns) {
              return panic("Unexpected verification table");
            }
            const { id, entityId, fileFieldId, scope, status } = row;
            saved.push({ id, entityId, fileFieldId, scope, status });
            return [{ id }];
          },
        }),
      }),
    }),
  };
  const base = context(tx, {
    visibleResources: { entity: [body.entityId], field: [body.fileFieldId] },
  });
  const input = (to: number) =>
    asTestRaw<Parameters<typeof create.handler>[0]>({
      ...base,
      body: { ...body, paragraphs: { from: 2, to } },
      recordAuditEvent: async (_tx: unknown, event: { resourceId: string }) => {
        audits.push(event.resourceId);
      },
      getOrgAISettings: createTestOrgAISettingsGetter({
        orgAIConfig: wireOrgAIConfig({
          provider: "openai",
          apiKey: "test-api-key",
          chatModel: "gpt-5.6",
        }),
      }),
    });
  const store = startFakeS3();
  const enqueue = spyOn(queue, "enqueueListVerificationRun").mockImplementation(
    committedEnqueue(
      "enqueueListVerificationRun",
      async () => await Promise.resolve(),
    ),
  );
  try {
    store.put(
      envBase.S3_BUCKET,
      createFileKey({
        organizationId: base.session.activeOrganizationId,
        workspaceId: base.workspaceId,
        fileId,
        mimeType: PDF_MIME_TYPE,
      }),
      bytes,
      PDF_MIME_TYPE,
    );
    await check({
      input,
      body,
      lines,
      read: async () => ({
        saved,
        audits,
        queued: enqueue.mock.calls.map(([job]) => job.runId),
      }),
    });
  } finally {
    enqueue.mockRestore();
    store.stop();
  }
};

export const withVerificationPdf = async (check: VerificationPdfCheck) =>
  await withTestConfig(env, async (testState) => {
    testState.setConfig("FEATURE_LEGAL_LISTS", true);
    testState.setConfig("USAGE_ENFORCEMENT_ENABLED", false);
    testState.setConfig("AI_PROVIDER", "openrouter");
    testState.setConfig("OPENROUTER_API_KEY", "test-openrouter-instance-key");
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
    testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
      "legal-lists": [{ type: "organization", organizationId: "org_a" }],
      "list-verification": [
        {
          type: "member",
          organizationId: "org_a",
          email: "member@example.test",
        },
      ],
    });
    await checkVerificationPdf(check);
  });
