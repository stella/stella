import { panic, Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { manifestNamedConditions } from "@stll/docx-engine/manifest-conditions";
import { mergeManifestWithDiscovery } from "@stll/docx-engine/template-manifest";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { fileSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { deriveManifest } from "@/api/lib/docx/derived-manifest";
import { discoverTemplate } from "@/api/lib/docx/discover-template";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { scanTemplateUpload } from "@/api/lib/templates/scan-template-upload";
import {
  discoverTemplateSource,
  loadStoredTemplateSource,
} from "@/api/lib/templates/template-fill-service";

const discoverBodySchema = v.object({
  file: v.optional(
    fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument }),
  ),
  templateId: v.optional(resourceIdSchema("template")),
});

type DiscoverProps = {
  organizationId: SafeId<"organization">;
  body: {
    file?: File | undefined;
    templateId?: SafeId<"template"> | undefined;
  };
  scopedDb?: ScopedDb | undefined;
};

type DiscoverResult = Result<
  {
    fields: ReturnType<typeof mergeManifestWithDiscovery>;
    conditions: ReturnType<typeof manifestNamedConditions>;
    structureErrors: Awaited<
      ReturnType<typeof discoverTemplate>
    >["structureErrors"];
  },
  HandlerError
>;

export const discoverHandler = async ({
  organizationId,
  scopedDb,
  body: { file, templateId },
}: DiscoverProps): Promise<DiscoverResult> => {
  if (templateId !== undefined) {
    if (scopedDb === undefined) {
      panic("Stored template discovery requires scopedDb");
    }
    const loaded = await loadStoredTemplateSource({
      templateId,
      organizationId,
      scopedDb,
    });
    if (Result.isError(loaded)) {
      return Result.err(loaded.error);
    }
    const { discovered, manifest } = await discoverTemplateSource({
      source: loaded.value,
      organizationId,
      scopedDb,
    });
    return Result.ok({
      fields: mergeManifestWithDiscovery(manifest, discovered),
      conditions: manifestNamedConditions(manifest),
      structureErrors: discovered.structureErrors,
    });
  }
  if (file === undefined) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "A file or templateId is required",
      }),
    );
  }
  if (file.type !== DOCX_MIME_TYPE) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Invalid file type. Expected a DOCX file.",
      }),
    );
  }

  const scanned = await scanTemplateUpload(file);
  if (Result.isError(scanned)) {
    return Result.err(scanned.error);
  }

  const discovered = await discoverTemplate(scanned.value);
  const manifest = deriveManifest(discovered);

  return Result.ok({
    fields: mergeManifestWithDiscovery(manifest, discovered),
    conditions: manifestNamedConditions(manifest),
    structureErrors: discovered.structureErrors,
  });
};

const config = {
  effect: "unverified",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Processes template content and returns parsed data or saved-document metadata rather than stored-file bytes.",
  },
  description:
    "Inspect DOCX fields, marker configuration, named conditions and structural errors. " +
    "With templateId, resolve the stored template and linked clauses; otherwise inspect uploaded bytes. Stores nothing.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  access: "read",
  transport: {
    type: "file-input",
    input: { field: "file", required: false, mediaTypes: [DOCX_MIME_TYPE] },
    alternative: {
      type: "partial",
      via: ["templates.get"],
      limitation:
        "returns the discovered fields of a template already stored; it cannot inspect a newly supplied DOCX",
    },
  },
  body: discoverBodySchema,
} satisfies HandlerConfig;

const discoverTemplateHandler = createSafeRootHandler(
  config,
  async function* ({ session, scopedDb, body }) {
    const result = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await discoverHandler({
            organizationId: session.activeOrganizationId,
            body,
            scopedDb,
          }),
        catch: (cause) =>
          cause instanceof HandlerError
            ? cause
            : new HandlerError({
                status: 500,
                message: "Internal server error",
                cause,
              }),
      }),
    );
    return result;
  },
);

export default discoverTemplateHandler;
