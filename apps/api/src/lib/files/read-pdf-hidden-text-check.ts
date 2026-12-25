import { panic, Result, TaggedError } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { pdfHiddenTextChecks } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { decryptContent } from "@/api/lib/content-encryption";
import {
  PDF_HIDDEN_TEXT_STATUS,
  type PdfNotCheckedReason,
} from "@/api/lib/files/pdf-hidden-text-check-domain";
import {
  type PdfHiddenTextFindings,
  pdfHiddenTextFindingsSchema,
} from "@/api/lib/files/record-pdf-hidden-text-check";

export class PdfHiddenTextFindingsError extends TaggedError(
  "PdfHiddenTextFindingsError",
)<{
  message: string;
  cause: unknown;
}> {}

export type PdfHiddenTextCheck =
  /** No reading has recorded a result for this version. */
  | { status: "none" }
  | { status: "none_found" }
  | { status: "not_checked"; reason: PdfNotCheckedReason }
  | { status: "found"; findings: PdfHiddenTextFindings };

type ReadPdfHiddenTextCheckOptions = {
  entityVersionId: SafeId<"entityVersion">;
  organizationId: SafeId<"organization">;
  /** The file asked about; a version can hold more than one. */
  sourceSha256Hex: string;
  workspaceId: SafeId<"workspace">;
};

const selectCheck = async (
  tx: Pick<Transaction, "select">,
  {
    entityVersionId,
    organizationId,
    sourceSha256Hex,
    workspaceId,
  }: ReadPdfHiddenTextCheckOptions,
) =>
  (
    await tx
      .select({
        outcome: pdfHiddenTextChecks.outcome,
        notCheckedReason: pdfHiddenTextChecks.notCheckedReason,
        findingsCiphertext: pdfHiddenTextChecks.findingsCiphertext,
        findingsIv: pdfHiddenTextChecks.findingsIv,
      })
      .from(pdfHiddenTextChecks)
      .where(
        and(
          eq(pdfHiddenTextChecks.workspaceId, workspaceId),
          eq(pdfHiddenTextChecks.organizationId, organizationId),
          eq(pdfHiddenTextChecks.entityVersionId, entityVersionId),
          eq(pdfHiddenTextChecks.sourceSha256Hex, sourceSha256Hex),
        ),
      )
      .limit(1)
  ).at(0);

export const readPdfHiddenTextCheck = async (
  tx: Pick<Transaction, "select">,
  options: ReadPdfHiddenTextCheckOptions,
): Promise<Result<PdfHiddenTextCheck, PdfHiddenTextFindingsError>> => {
  const row = await selectCheck(tx, options);
  if (row === undefined) {
    return Result.ok({ status: "none" });
  }
  switch (row.outcome) {
    case PDF_HIDDEN_TEXT_STATUS.noneFound:
      return Result.ok({ status: row.outcome });
    case PDF_HIDDEN_TEXT_STATUS.notChecked:
      return Result.ok({
        status: row.outcome,
        reason: row.notCheckedReason ?? panic("A check not run names why"),
      });
    case PDF_HIDDEN_TEXT_STATUS.found: {
      const { outcome: status } = row;
      const ciphertext =
        row.findingsCiphertext ?? panic("A finding holds its text");
      const iv = row.findingsIv ?? panic("A finding holds its text");
      return await Result.tryPromise({
        try: async () => ({
          status,
          findings: v.parse(
            pdfHiddenTextFindingsSchema,
            JSON.parse(
              await decryptContent(options.organizationId, ciphertext, iv),
            ),
          ),
        }),
        catch: (cause) =>
          new PdfHiddenTextFindingsError({
            message: "The hidden text found in this file could not be read",
            cause,
          }),
      });
    }
    default:
      row.outcome satisfies never;
      return panic("Unknown hidden-text check status");
  }
};
