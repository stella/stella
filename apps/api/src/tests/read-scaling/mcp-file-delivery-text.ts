import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { ScopedDb } from "@/api/db/safe-db";
import { fileComparisonUploads } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { deliverFile } from "@/api/lib/file-delivery/delivery";
import { resetWorkAdmissionForTesting } from "@/api/lib/load/work-admission";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";
import {
  handleReadFileDeliveryText,
  READ_FILE_DELIVERY_TEXT_TOOL_DEFINITION,
} from "@/api/mcp/file-delivery-text-tool";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { mcpToolArgs } from "@/api/tests/helpers/mcp-tool-args";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import type { seedEntityReadScaling } from "./entity-fixture";

type ReadFixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;

export const measureReadFileDeliveryText = async ({
  db,
  organizationId,
  safeDb,
  userId,
  workspaceId,
}: ReadFixture) => {
  const bytes = await minimalDocx("<w:p><w:r><w:t>Terms</w:t></w:r></w:p>");
  const id = createSafeId<"fileComparisonUpload">();
  const fileName = "agreement.docx";
  const expiry = "2099-01-01T00:00:00.000Z";
  await db.insert(fileComparisonUploads).values({
    id,
    organizationId,
    userId,
    kind: "delivery",
    status: "ready",
    expiresAt: new Date(expiry),
    declaredName: fileName,
    declaredSize: bytes.byteLength,
  });
  const scopedDb: ScopedDb = async (work) => (await safeDb(work)).unwrap();
  const context = asTestRaw<AuthorizedMcpRequestContext>({
    accessibleWorkspaceIdSet: new Set([workspaceId]),
    organizationId,
    userId,
    safeDb,
    scopedDb,
  });
  const delivery = (
    await deliverFile({
      bytes,
      contentType: DOCX_MIME_TYPE,
      fileName,
      downloadUrl: "https://storage.example.test/agreement",
      expiresAt: expiry,
      owner: {
        organizationId,
        userId,
        rights: {
          permissions: { workspace: ["read"] },
          featureId: null,
          scopes: ["stella:read"],
        },
        source: { type: "temporary", uploadId: id },
      },
    })
  ).unwrap();
  // The measured cost is the handler's own, so admission never refuses this
  // read for the test host's memory.
  resetWorkAdmissionForTesting({ readRssBytes: () => 0 });
  const storage = startFakeS3();
  try {
    storage.put(
      envBase.S3_BUCKET,
      fileComparisonObjectKey({ organizationId, uploadId: id }),
      bytes,
    );
    return await runWithMeasuredQueryCounter(async (counter) => {
      const response = await handleReadFileDeliveryText({
        args: mcpToolArgs(READ_FILE_DELIVERY_TEXT_TOOL_DEFINITION, {
          download_url: delivery.downloadUrl,
          text_cursor: 0,
        }),
        context,
      });
      if (
        response.status !== "success" ||
        response.data.text.status !== "available"
      ) {
        return panic(
          "File delivery text scaling requires the original text page",
        );
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response.data)),
        rows: 1,
      };
    });
  } finally {
    storage.stop();
    resetWorkAdmissionForTesting();
  }
};
