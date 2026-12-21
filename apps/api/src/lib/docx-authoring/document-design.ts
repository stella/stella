import { Result } from "better-result";

import type { DocumentStarter } from "@stll/api-contract/document-design";
import { documentToDocx } from "@stll/docx-authoring/document";
import { classifyFailure } from "@stll/errors";
import { createStellaStyleDocumentPreset } from "@stll/folio-core/server";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createTemplateBuffer } from "@/api/lib/docx-authoring/create-template-buffer";
import { createDocumentStarter } from "@/api/lib/docx-authoring/starter";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink, gradeFailure } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { readStyleSetEditorPreset } from "@/api/lib/style-set-editor";
import { readStyleSetPackage } from "@/api/lib/style-sets";

const DESIGN_RENDER_FAILURE = failureSink({
  event: "documents.design_render_failed",
  expected: [],
});

type DocumentDesignOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  styleSetId: SafeId<"styleSet"> | null;
  starter?: DocumentStarter | undefined;
};

/** Preview and creation use the same source, including the original blank package. */
export const renderDocumentDesign = async ({
  safeDb,
  organizationId,
  styleSetId,
  starter,
}: DocumentDesignOptions) => {
  const stored =
    styleSetId === null
      ? null
      : await readStyleSetPackage({ safeDb, organizationId, styleSetId });
  if (stored && Result.isError(stored)) {
    return Result.err(stored.error);
  }

  return await Result.tryPromise({
    try: async () => {
      if (!starter) {
        return stored
          ? stored.value.file.bytes
          : await createTemplateBuffer({ type: "stella" });
      }
      const preset = stored
        ? (await readStyleSetEditorPreset(stored.value.file, stored.value.name))
            .preset
        : createStellaStyleDocumentPreset();
      return await documentToDocx(createDocumentStarter({ preset, starter }));
    },
    catch: (cause) =>
      classifyFailure(
        new HandlerError({
          status: 500,
          message: "Could not create the document.",
          cause,
        }),
        gradeFailure(readEvidence(cause), DESIGN_RENDER_FAILURE).reason,
      ),
  });
};
