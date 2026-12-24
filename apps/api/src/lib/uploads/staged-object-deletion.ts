import { Result } from "better-result";

import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import { withTimeout } from "@/api/lib/with-timeout";

const STAGED_OBJECT_DELETE_TIMEOUT_MS = 30 * 1000;

export type DeleteStagedObject = (
  key: string,
  signal: AbortSignal,
) => Promise<
  Awaited<ReturnType<typeof deleteOrganizationFileWithSignal>> | undefined
>;

type StagedObjectDeletion = {
  deleteObject?: DeleteStagedObject | undefined;
  key: string;
  signal?: AbortSignal | undefined;
};

/**
 * Delete one staged object before the row that names it goes. A row removed
 * first leaves bytes nothing can name; a row left behind is retried
 * harmlessly, because deleting an absent key succeeds.
 */
export const deleteStagedObject = async ({
  deleteObject = deleteOrganizationFileWithSignal,
  key,
  signal,
}: StagedObjectDeletion): Promise<Result<void, unknown>> => {
  const deleted = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async (operationSignal) => await deleteObject(key, operationSignal),
        {
          label: "staged-object.delete",
          signal,
          timeoutMs: STAGED_OBJECT_DELETE_TIMEOUT_MS,
        },
      ),
    catch: (cause) => cause,
  });
  return Result.flatten(deleted.map((value) => value ?? Result.ok(undefined)));
};
