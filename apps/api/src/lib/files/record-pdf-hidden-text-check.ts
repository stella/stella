/** What native extraction found of text a PDF version holds and does not show. */

import * as v from "valibot";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";

import { pdfHiddenTextChecks } from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import {
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { lockForWrite } from "@/api/lib/db/lock-for-write";
import {
  PDF_HIDDEN_TEXT_STATUS,
  PDF_NOT_CHECKED_REASON,
} from "@/api/lib/files/pdf-hidden-text-check-domain";
import { hiddenTextSchema } from "@/api/lib/files/pdf-worker-protocol";
import type { ModelPdfCheck } from "@/api/lib/files/visible-pdf";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";

/** The encrypted part of a check: everything that quotes the document. */
export const pdfHiddenTextFindingsSchema = v.strictObject({
  /** How many there are; `hidden` lists the first of them. */
  hiddenTotal: v.number(),
  hidden: v.array(hiddenTextSchema),
  hidingPages: v.array(v.number()),
});

export type PdfHiddenTextFindings = v.InferOutput<
  typeof pdfHiddenTextFindingsSchema
>;

const NO_FINDINGS = {
  hiddenPageCount: 0,
  findingsCiphertext: null,
  findingsIv: null,
} as const;

const resultOf = async (
  organizationId: SafeId<"organization">,
  check: ModelPdfCheck,
) => {
  if (check.status !== "read") {
    return {
      ...NO_FINDINGS,
      outcome: PDF_HIDDEN_TEXT_STATUS.notChecked,
      notCheckedReason:
        check.status === "refused"
          ? check.reason
          : PDF_NOT_CHECKED_REASON.unfinished,
    };
  }
  if (check.shown === null) {
    return {
      ...NO_FINDINGS,
      outcome: PDF_HIDDEN_TEXT_STATUS.noneFound,
      notCheckedReason: null,
    };
  }
  const { hidden, hiddenTotal, shown } = check;
  const findings: PdfHiddenTextFindings = {
    hidden,
    hiddenTotal,
    hidingPages: shown.hidingPages,
  };
  const { ciphertext, iv } = await encryptContent(
    organizationId,
    JSON.stringify(findings),
  );
  return {
    outcome: PDF_HIDDEN_TEXT_STATUS.found,
    notCheckedReason: null,
    hiddenPageCount: shown.hidingPages.length,
    findingsCiphertext: ciphertext,
    findingsIv: iv,
  };
};

type RecordPdfHiddenTextCheckOptions = {
  check: ModelPdfCheck;
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  organizationId: SafeId<"organization">;
  sourceSha256Hex: string;
  workspaceId: SafeId<"workspace">;
};

/** The version's row always describes its latest reading. */
export const recordPdfHiddenTextCheck = async (
  db: Pick<RootDatabase, "transaction">,
  { check, ...scope }: RecordPdfHiddenTextCheckOptions,
): Promise<void> => {
  const { organizationId, workspaceId, sourceSha256Hex } = scope;
  const result = await resultOf(organizationId, check);
  const recorded = await withAggregateTransaction(db, async (tx) => {
    const parents = await lockForWrite(tx, {
      organizationIds: [organizationId],
      workspaceIds: [workspaceId],
    });
    if (
      !parents.organizationIds.has(organizationId) ||
      !parents.workspaceIds.has(workspaceId)
    ) {
      return false;
    }
    // The document may have been deleted while its file was read. A deletion
    // takes the entity before its versions, so this does too.
    const entity = await withAggregateLock({
      tx,
      aggregate: "entity",
      id: { id: scope.entityId, workspaceId },
      mode: "key share",
    });
    if (entity.status !== "locked") {
      return false;
    }
    const version = await withAggregateLock({
      tx,
      aggregate: "entityVersion",
      id: { id: scope.entityVersionId, workspaceId },
      mode: "key share",
    });
    if (version.status !== "locked") {
      return false;
    }
    const latest = { ...result, sourceSha256Hex, checkedAt: new Date() };
    // audit: skip - derived from the file the audited upload already stored
    await tx
      .insert(pdfHiddenTextChecks)
      .values({ ...scope, ...latest })
      .onConflictDoUpdate({
        target: pdfHiddenTextChecks.entityVersionId,
        set: latest,
      });
    return true;
  });
  // People who have the document open see that it is no longer unchecked.
  if (recorded) {
    broadcastWorkspaceResourceUpdated(
      workspaceId,
      resourceRef({ type: RESOURCE_TYPE.ENTITY, id: scope.entityId }),
    );
  }
};
