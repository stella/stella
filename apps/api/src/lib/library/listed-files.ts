import { panic, Result } from "better-result";

import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { storedKeyForOrganization } from "@/api/lib/file-key";
import { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";
import type { MultiPartRevisionInput } from "@/api/lib/library/assemble-revision";
import type { ListedRevisionFile } from "@/api/lib/library/revision-files";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";

/** Opens the stored files of an edition, in reading order. */
export const loadListedFiles = async ({
  organizationId,
  files,
}: {
  organizationId: SafeId<"organization">;
  files: readonly ListedRevisionFile[];
}): Promise<Result<MultiPartRevisionInput[], HandlerError>> => {
  if (files.length === 0) {
    return Result.ok([]);
  }
  const loaded = await Result.tryPromise({
    try: async () =>
      await Promise.all(
        files.map(async (part, idx) => {
          const scopedKey = storedKeyForOrganization(
            part.objectKey,
            organizationId,
          );
          if (!scopedKey) {
            return panic("Library source file key outside organization scope");
          }
          const file = await readTenantStoredFile({
            key: scopedKey,
            mimeType: part.mime,
            fileName: sanitizeFilename(part.filename),
            scope: { organizationId },
            signal: AbortSignal.timeout(30_000),
          });
          return {
            sourceFileId: part.sourceFileId,
            logicalPartId: part.logicalPartId,
            ordinal: idx,
            partLabel: part.partLabel,
            volumeLabel: part.volumeLabel,
            sha256Hex: part.sha256Hex,
            file,
          } satisfies MultiPartRevisionInput;
        }),
      ),
    catch: (cause) =>
      new HandlerError({
        status: 500,
        code: "upstream_unavailable",
        message: "The stored files of this edition could not be opened.",
        cause,
      }),
  });
  return loaded;
};
