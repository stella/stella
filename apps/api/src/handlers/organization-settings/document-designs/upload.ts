import { Result } from "better-result";
import * as v from "valibot";

import { designName } from "@stll/api-contract/document-design";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { MAX_ORGANIZATION_LETTERHEAD_BYTES } from "@stll/api-contract/organization-letterhead";

import { resultTx } from "@/api/db/safe-db";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { fileSchema } from "@/api/lib/custom-schema";

import { letterheadUpdates } from "../letterhead/common";
import { prepareLetterheadUpload } from "../letterhead/prepare-upload";
import { changeDesigns } from "./storage";

export default createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    description: "Create a named letterhead from a DOCX.",
    permissions: { organizationSettings: ["update"] },
    accountAccess: ACCOUNT_ACCESS.standard,
    aggregateMutation: {
      type: "aggregate",
      aggregates: ["organizationSettings"],
    },
    realtime: letterheadUpdates,
    mcp: { type: "internal", reason: "native_tool_ui" },
    transport: {
      type: "file-input",
      input: { field: "file", required: true, mediaTypes: [DOCX_MIME_TYPE] },
      alternative: {
        type: "none",
        reason:
          "Letterhead setup requires the source DOCX with its embedded images and page settings.",
      },
    },
    contentDelivery: {
      type: "none",
      reason: "Returns only the identifier of the new letterhead.",
    },
    body: v.strictObject({
      name: designName,
      file: fileSchema({ maxBytes: MAX_ORGANIZATION_LETTERHEAD_BYTES }),
    }),
  },
  async function* ({ body, safeDb, session, recordAuditEvent }) {
    const docx = yield* Result.await(prepareLetterheadUpload(body.file));
    const result = yield* Result.await(
      resultTx(
        safeDb,
        async (tx) =>
          await changeDesigns({
            tx,
            organizationId: session.activeOrganizationId,
            recordAuditEvent,
            change: { type: "upload", name: body.name, docx },
          }),
      ),
    );
    return Result.ok(result);
  },
);
