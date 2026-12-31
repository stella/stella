import { Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SafeDb } from "@/api/db/safe-db-types";
import { templateRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type {
  HandlerConfig,
  SafeHandlerGenerator,
} from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { displayNameSchema, fileSchema } from "@/api/lib/custom-schema";
import { createTemplateBuffer } from "@/api/lib/docx-authoring/create-template-buffer";
import { docxParserRefusalHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { scanUploadForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import {
  createRequestBudget,
  type RequestBudget,
} from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import {
  type CreatedTemplate,
  createStoredTemplate,
} from "@/api/lib/templates/create-template";

const createTemplateFromStylesBodySchema = v.object({
  name: displayNameSchema(),
  styleSource: fileSchema({
    maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument,
  }),
});

const DOCX_EXTENSION = ".docx";

type CreateTemplateFromStylesProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  body: {
    name: string;
    styleSource: File;
  };
  recordAuditEvent: AuditRecorder;
  budget: RequestBudget;
};

const createTemplateFromStylesHandler = async function* ({
  safeDb,
  organizationId,
  userId,
  body: { name, styleSource },
  recordAuditEvent,
  budget,
}: CreateTemplateFromStylesProps): SafeHandlerGenerator<CreatedTemplate> {
  if (
    styleSource.type !== DOCX_MIME_TYPE &&
    !styleSource.name.toLowerCase().endsWith(DOCX_EXTENSION)
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Invalid style source. Expected a DOCX file.",
      }),
    );
  }

  const scanned = yield* Result.await(
    scanUploadForHandler({
      bytes: await styleSource.arrayBuffer(),
      declaredMimeType: DOCX_MIME_TYPE,
      fileName: sanitizeFilenamePreservingExtension(styleSource.name),
    }),
  );

  // Folio reads only sanitized style resources, then creates a fresh package.
  // Source text, relationships, media, comments, and revisions are excluded.
  const remainingMs = yield* budget.remaining();
  const buffer = yield* Result.await(
    Result.tryPromise({
      try: async () =>
        await createTemplateBuffer({
          type: "style-source",
          file: scanned,
          name,
          signal: budget.signal,
          deadlineAtMs: performance.now() + remainingMs,
        }),
      catch: (cause) =>
        docxParserRefusalHandlerError(cause) ??
        budget.explain(
          new HandlerError({
            status: 400,
            message: "Could not extract styles from the DOCX file.",
            cause,
          }),
        ),
    }),
  );

  const fileName = sanitizeFilenamePreservingExtension(`${name}.docx`);
  // The rebuilt package is new bytes, so it is scanned before it is stored.
  const file = yield* Result.await(
    scanUploadForHandler({
      bytes: buffer,
      declaredMimeType: DOCX_MIME_TYPE,
      fileName,
    }),
  );

  return Result.ok(
    yield* Result.await(
      budget.store(
        async () =>
          await Result.gen(async function* () {
            return yield* createStoredTemplate({
              safeDb,
              organizationId,
              userId,
              file,
              name,
              fileName,
              recordAuditEvent,
            });
          }),
      ),
    ),
  );
};

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Stores a template and returns its metadata rather than file bytes.",
  },
  description:
    "Create an empty template that takes its styles from an uploaded DOCX. " +
    "Only sanitized style resources are read and a fresh package is written, " +
    "so the source document's text, images, comments, and revisions never " +
    "enter the template. Any upload whose file name ends in .docx is " +
    "accepted whatever media type it declares.",
  permissions: { template: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: templateRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  transport: {
    type: "file-input",
    input: {
      field: "styleSource",
      required: true,
      // Empty because the handler enforces no media type: it accepts any type
      // whose filename ends in `.docx`.
      mediaTypes: [],
    },
    alternative: {
      type: "partial",
      via: ["style-sets.from-editor.create", "templates.from-style-set.create"],
      limitation:
        "the styles must be declared as settings rather than extracted from a DOCX",
    },
  },
  body: createTemplateFromStylesBodySchema,
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
} satisfies HandlerConfig;

const createTemplateFromStyles = createSafeRootHandler(
  config,
  async function* ({ request, safeDb, session, user, body, recordAuditEvent }) {
    const budget = createRequestBudget({
      workMs: REQUEST_WORK_LIMIT_MS,
      signal: request.signal,
    });
    return yield* createTemplateFromStylesHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      body,
      recordAuditEvent,
      budget,
    });
  },
);

export default createTemplateFromStyles;
