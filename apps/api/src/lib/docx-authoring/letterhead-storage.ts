import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { classifyFailure } from "@stll/errors";

import type { SafeDb } from "@/api/db/safe-db-types";
import { organizationLetterheads, organizationSettings } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink, gradeFailure } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";

const LETTERHEAD_READ_FAILURE = failureSink({
  event: "documents.letterhead_read_failed",
  expected: [],
});

export const EMPTY_LETTERHEAD_REVISION = "none";

export const readOrganizationLetterhead = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  const [row] = await tx
    .select({
      docx: organizationSettings.letterheadDocx,
      revision: organizationSettings.letterheadRevision,
    })
    .from(organizationSettings)
    .where(eq(organizationSettings.organizationId, organizationId))
    .limit(1);
  return row ?? { docx: null, revision: EMPTY_LETTERHEAD_REVISION };
};

type LoadOrganizationLetterheadOptions = {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  namedId?: string | undefined;
};

export const loadOrganizationLetterhead = async ({
  organizationId,
  safeDb,
  namedId,
}: LoadOrganizationLetterheadOptions) => {
  const read = await safeDb(async (tx) => {
    if (!namedId) {
      return await readOrganizationLetterhead(tx, organizationId);
    }
    const [row] = await tx
      .select({ docx: organizationLetterheads.docx })
      .from(organizationLetterheads)
      .where(
        and(
          eq(organizationLetterheads.organizationId, organizationId),
          eq(organizationLetterheads.id, namedId),
        ),
      )
      .limit(1);
    return { docx: row?.docx ?? null };
  });
  if (Result.isError(read)) {
    return Result.err(
      classifyFailure(
        new HandlerError({
          status: 500,
          message: "Could not read the organization letterhead. Try again.",
          cause: read.error,
        }),
        gradeFailure(readEvidence(read.error), LETTERHEAD_READ_FAILURE).reason,
      ),
    );
  }
  return Result.ok(read.value.docx);
};
