import { Result } from "better-result";

import type { Stationery } from "@stll/api-contract/document-design";
import { LETTERHEAD_NOT_APPLIED_CODE } from "@stll/api-contract/organization-letterhead";
import { applyDocumentLetterhead } from "@stll/docx-authoring/letterhead";

import { safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import { loadOrganizationLetterhead } from "@/api/lib/docx-authoring/letterhead-storage";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

type AuthoredDocumentOptions = ({ scopedDb: ScopedDb } | { safeDb: SafeDb }) & {
  stationery?: Stationery | undefined;
  organizationId: SafeId<"organization">;
  kind: "generated" | "template";
  document: Uint8Array | ArrayBuffer;
  applyLetterhead?: boolean | undefined;
};

/** Only authored documents enter here. Imported files use the same storage writer. */
export const prepareAuthoredDocument = async ({
  stationery,
  organizationId,
  kind,
  document,
  applyLetterhead = true,
  ...db
}: AuthoredDocumentOptions): Promise<
  Result<Uint8Array | ArrayBuffer, HandlerError<422 | 500>>
> => {
  if (!applyLetterhead || stationery?.type === "none") {
    return Result.ok(document);
  }
  const loaded = await loadOrganizationLetterhead({
    organizationId,
    safeDb: "safeDb" in db ? db.safeDb : safeDbFromScoped(db.scopedDb),
    namedId: stationery?.type === "named" ? stationery.id : undefined,
  });
  if (Result.isError(loaded)) {
    return Result.err(loaded.error);
  }
  if (!loaded.value) {
    if (stationery) {
      return Result.err(
        new HandlerError({
          status: 422,
          code: LETTERHEAD_NOT_APPLIED_CODE,
          message:
            "This letterhead is no longer available. Choose another letterhead.",
        }),
      );
    }
    return Result.ok(document);
  }
  const result = await applyDocumentLetterhead({
    document:
      document instanceof Uint8Array ? document : new Uint8Array(document),
    letterhead: loaded.value,
    kind,
  });
  if (Result.isError(result)) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: LETTERHEAD_NOT_APPLIED_CODE,
        message: result.error.message,
      }),
    );
  }
  return Result.ok(result.value);
};
