import { Result } from "better-result";

import { LETTERHEAD_NOT_APPLIED_CODE } from "@stll/api-contract/organization-letterhead";
import { applyDocumentLetterhead } from "@stll/docx-authoring/letterhead";

import { safeDbFromScoped } from "@/api/db/safe-db";
import type { ScopedDb } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import { loadOrganizationLetterhead } from "@/api/lib/docx-authoring/letterhead-storage";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

type AuthoredDocumentOptions = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  kind: "generated" | "template";
  document: Uint8Array | ArrayBuffer;
  applyLetterhead?: boolean | undefined;
};

/** Only authored documents enter here. Imported files use the same storage writer. */
export const prepareAuthoredDocument = async ({
  scopedDb,
  organizationId,
  kind,
  document,
  applyLetterhead = true,
}: AuthoredDocumentOptions): Promise<
  Result<Uint8Array | ArrayBuffer, HandlerError<422 | 500>>
> => {
  if (!applyLetterhead) {
    return Result.ok(document);
  }
  const loaded = await loadOrganizationLetterhead({
    organizationId,
    safeDb: safeDbFromScoped(scopedDb),
  });
  if (Result.isError(loaded)) {
    return Result.err(loaded.error);
  }
  if (!loaded.value) {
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
