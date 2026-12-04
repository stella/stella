import { Result } from "better-result";

import { ZIP_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { readZipArchivePreview } from "@/api/lib/files/archive-preview";
import {
  readingZipNames,
  readLegalFilePreview,
} from "@/api/lib/files/read-legal-file-preview";

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: { type: "audited" },
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "upload_mechanics" },
  params: workspaceParams({ fieldId: resourceIdSchema("field") }),
} satisfies WorkspaceHandlerConfig;

/** A ZIP archive's files, each a part of the file, with their text. */
export const zipArchivePreviewEndpoint = createSafeHandler(
  config,
  async function* ({
    params: { fieldId },
    scopedDb,
    workspaceId,
    session,
    recordAuditEvent,
  }) {
    const result = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readLegalFilePreview(
            {
              fieldId,
              scopedDb,
              workspaceId,
              organizationId: session.activeOrganizationId,
              recordAuditEvent,
            },
            [ZIP_FILE_FORMAT.kind],
            readingZipNames(readZipArchivePreview),
          ),
      ),
    );
    return Result.ok(yield* result);
  },
);
