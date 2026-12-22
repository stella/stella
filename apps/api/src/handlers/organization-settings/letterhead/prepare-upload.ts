import { Result } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  LETTERHEAD_NOT_APPLIED_CODE,
  MAX_ORGANIZATION_LETTERHEAD_BYTES,
} from "@stll/api-contract/organization-letterhead";
import { validateLetterhead } from "@stll/docx-authoring/letterhead";

import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { scanTemplateUpload } from "@/api/lib/templates/scan-template-upload";

export const prepareLetterheadUpload = async (file: File) =>
  await Result.gen(async function* () {
    if (
      file.type !== DOCX_MIME_TYPE &&
      !file.name.toLowerCase().endsWith(".docx")
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "document_format_unsupported",
          message: "Upload a DOCX file for the organization letterhead.",
        }),
      );
    }
    const scanned = yield* Result.await(scanTemplateUpload(file));
    const prepared = await validateLetterhead(new Uint8Array(scanned.bytes));
    if (Result.isError(prepared)) {
      return Result.err(
        new HandlerError({
          status: 422,
          code: LETTERHEAD_NOT_APPLIED_CODE,
          message: prepared.error.message,
        }),
      );
    }
    if (prepared.value.byteLength > MAX_ORGANIZATION_LETTERHEAD_BYTES) {
      return Result.err(
        new HandlerError({
          status: 413,
          code: LETTERHEAD_NOT_APPLIED_CODE,
          message:
            "The prepared letterhead is too large. Reduce the size of its images and upload it again.",
        }),
      );
    }

    return Result.ok(prepared.value);
  });
