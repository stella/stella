import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db";
import { entities, fields, templates } from "@/api/db/schema";
import { env } from "@/api/env";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { createFileKey } from "@/api/lib/files/utils";
import { HOUSE_STYLE_TEMPLATE_TAG } from "@/api/lib/templates/reformat-into-template-contract";
import {
  handleReformatIntoTemplateDownloadTool,
  REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION,
} from "@/api/mcp/reformat-into-template-tool";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { mcpToolArgs } from "@/api/tests/helpers/mcp-tool-args";
import {
  reformatSourceFixture,
  reformatTemplateFixture,
} from "@/api/tests/helpers/reformat-docx-fixtures";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import type { seedEntityReadScaling } from "./entity-fixture";

export const measureReformatDownloadTool = async ({
  db,
  organizationId,
  userId,
  workspaceId,
  versionEntityId,
  safeDb,
}: Awaited<ReturnType<typeof seedEntityReadScaling>>) => {
  const entity = await db.query.entities.findFirst({
    where: { id: { eq: versionEntityId } },
    columns: { currentVersionId: true },
  });
  const versionId =
    entity?.currentVersionId ?? panic("Missing current version");
  const field = await db.query.fields.findFirst({
    where: { entityVersionId: { eq: versionId } },
    columns: { id: true },
    orderBy: { id: "asc" },
  });
  const fieldId = field?.id ?? panic("Missing file field");
  const fileId = createSafeId<"userFile">();
  const templateId = createSafeId<"template">();
  const templateKey = `${organizationId}/templates/${templateId}.docx`;
  const [source, template] = await Promise.all([
    reformatSourceFixture(),
    reformatTemplateFixture(),
  ]);
  await db
    .update(fields)
    .set({
      content: {
        type: "file",
        version: 1,
        id: fileId,
        fileName: "Services agreement.docx",
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: source.byteLength,
        sha256Hex: sha256Hex(source),
        encrypted: false,
        pdfFileId: null,
      },
    })
    .where(eq(fields.id, fieldId));
  await db
    .update(entities)
    .set({ name: "Services agreement" })
    .where(eq(entities.id, versionEntityId));
  await db.insert(templates).values({
    id: templateId,
    organizationId,
    createdBy: userId,
    name: "Agreement",
    fileName: "template.docx",
    s3Key: templateKey,
    scanState: "scanned",
    sizeBytes: template.byteLength,
    tags: [HOUSE_STYLE_TEMPLATE_TAG],
    whenToUse: "Service agreements",
  });
  const storage = startFakeS3();
  try {
    storage.put(
      env.S3_BUCKET,
      createFileKey({
        organizationId,
        workspaceId,
        fileId,
        mimeType: DOCX_MIME_TYPE,
      }),
      source,
      DOCX_MIME_TYPE,
    );
    storage.put(env.S3_BUCKET, templateKey, template, DOCX_MIME_TYPE);
    return await runWithMeasuredQueryCounter(async (counter) => {
      const scopedDb: ScopedDb = async (work) =>
        (
          await safeDb(async (tx) => {
            await tx.execute(sql`SELECT
            set_config('app.organization_id', ${organizationId}, true),
            set_config('app.user_id', ${userId}, true)`);
            return await work(tx);
          })
        ).unwrap();
      const response = await handleReformatIntoTemplateDownloadTool({
        args: mcpToolArgs(REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION, {
          document_id: versionEntityId,
        }),
        context: asTestRaw<
          Parameters<
            typeof handleReformatIntoTemplateDownloadTool
          >[0]["context"]
        >({
          accessibleWorkspaceIds: [workspaceId],
          accessibleWorkspaceIdSet: new Set([workspaceId]),
          organizationId,
          memberRole: "owner",
          recordAuditEvent: async () => {
            await Promise.resolve();
          },
          scopedDb,
          userId,
        }),
      });
      if ("egress" in response || response.status !== "success") {
        return panic(
          `Reformat scaling requires a successful download: ${JSON.stringify(response)}`,
        );
      }
      return {
        responseBytes: Buffer.byteLength(JSON.stringify(response.data)),
        rows: 1,
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
      };
    });
  } finally {
    storage.stop();
  }
};
