import { Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { templateDocumentRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { fileSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import { scanTemplateUpload } from "@/api/lib/templates/scan-template-upload";
import { writeStoredTemplate } from "@/api/lib/templates/write-template";

const saveDocumentBodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  file: fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument }),
});

const saveDocumentParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
});

const config = {
  effect: "write",
  contract: "replace",
  precondition: {
    type: "updatedAt",
    field: "expectedUpdatedAt",
  },
  contentDelivery: {
    type: "none",
    reason:
      "Stores a template and returns its metadata rather than file bytes.",
  },
  description:
    "Store an edited DOCX as the template's next version: the file becomes " +
    "the current body, its field configuration is read from the markers it " +
    "carries, and the previous version stays in history. Refused once the " +
    "template holds its maximum number of versions.",
  permissions: { template: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: templateDocumentRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  transport: {
    type: "file-input",
    input: { field: "file", required: true, mediaTypes: [DOCX_MIME_TYPE] },
    alternative: {
      type: "none",
      reason:
        "the new template version IS the edited DOCX body; no capability accepts that body as JSON",
    },
  },
  params: saveDocumentParamsSchema,
  body: saveDocumentBodySchema,
} satisfies HandlerConfig;

// Persists a Folio-edited template body as a new immutable version. The DOCX
// is the template, so the version's field configuration is whatever its markers
// declare: a marker the editor deleted takes its field with it, and one it
// added arrives configured by the filters written on it.
const saveTemplateDocument = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, params, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const { templateId } = params;
    const { file } = body;

    if (file.type !== DOCX_MIME_TYPE) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Invalid file type. Expected a DOCX file.",
        }),
      );
    }

    const scanned = yield* Result.await(scanTemplateUpload(file));

    const existing = yield* Result.await(
      safeDb((tx) =>
        tx.query.templates.findFirst({
          where: {
            id: { eq: templateId },
            organizationId: { eq: organizationId },
          },
          columns: { id: true },
        }),
      ),
    );

    if (!existing) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "template_not_found",
          message: "Template not found",
        }),
      );
    }

    const written = yield* Result.await(
      Result.gen(() =>
        writeStoredTemplate({
          safeDb,
          organizationId,
          templateId,
          mode: {
            type: "new-version",
            expectedUpdatedAt: body.expectedUpdatedAt,
          },
          editorId: user.id,
          recordAuditEvent,
          prepare: () => Result.ok({ file: scanned }),
        }),
      ),
    );

    return Result.ok(written.row);
  },
);

export default saveTemplateDocument;
