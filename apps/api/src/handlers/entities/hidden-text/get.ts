/** What stella found of text a matter document's PDF holds and does not show. */

import { Result } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { classifyFailure } from "@stll/errors";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type {
  SafeHandlerGenerator,
  WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  PDF_HIDDEN_TEXT_STATUS,
  PDF_NOT_CHECKED_REASON,
} from "@/api/lib/files/pdf-hidden-text-check-domain";
import { readPdfHiddenTextCheck } from "@/api/lib/files/read-pdf-hidden-text-check";
import type { PdfHiddenTextCheck } from "@/api/lib/files/read-pdf-hidden-text-check";

const config = {
  effect: "read",
  contract: "patch",
  description:
    "Read what the check for hidden text found in one PDF of a matter " +
    "document: text the file holds and its pages do not show, with its page, " +
    "place and the reason it does not show. `none` means the file has not " +
    "been checked yet; `not_checked` says why a check could not be made; " +
    "`not_pdf` means the file is of another type.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({
    entityId: resourceIdSchema("entity"),
    fieldId: resourceIdSchema("field"),
  }),
} satisfies WorkspaceHandlerConfig;

/** A file of another type, such as a Word document shown as a PDF. */
const NOT_PDF = "not_pdf";

type HiddenTextAnswer = PdfHiddenTextCheck | { status: typeof NOT_PDF };

const notFound = () =>
  Result.err(
    new HandlerError({
      status: 404,
      code: "not_found",
      message: "File not found",
    }),
  );

const readHiddenText = createSafeHandler(
  config,
  async function* ({
    params: { entityId, fieldId },
    safeDb,
    session,
    workspaceId,
  }): SafeHandlerGenerator<HiddenTextAnswer> {
    const field = yield* Result.await(
      safeDb((tx) =>
        tx.query.fields.findFirst({
          where: { id: { eq: fieldId }, workspaceId: { eq: workspaceId } },
          columns: { content: true, entityVersionId: true },
          with: {
            entityVersion: { columns: { entityId: true, deletedAt: true } },
          },
        }),
      ),
    );
    // One answer for all of these, so none confirms what exists elsewhere.
    if (
      field?.entityVersion?.entityId !== entityId ||
      field.entityVersion.deletedAt !== null ||
      field.content.type !== "file"
    ) {
      return notFound();
    }
    const { content, entityVersionId } = field;
    if (content.mimeType !== PDF_MIME_TYPE) {
      return Result.ok({ status: NOT_PDF });
    }
    // A file behind a password is never read, so no reading recorded why.
    if (content.encrypted) {
      return Result.ok({
        status: PDF_HIDDEN_TEXT_STATUS.notChecked,
        reason: PDF_NOT_CHECKED_REASON.encrypted,
      });
    }
    const stored = yield* Result.await(
      safeDb(
        async (tx) =>
          await readPdfHiddenTextCheck(tx, {
            entityVersionId,
            organizationId: session.activeOrganizationId,
            sourceSha256Hex: content.sha256Hex,
            workspaceId,
          }),
      ),
    );
    const check = yield* stored.mapError((cause) =>
      classifyFailure(
        new HandlerError({
          status: 500,
          message: "The hidden text found in this file could not be read",
          cause,
        }),
        "response_invalid",
      ),
    );
    return Result.ok(check);
  },
);

export default readHiddenText;
