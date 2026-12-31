import { Result, TaggedError } from "better-result";
import { eq, inArray, sql } from "drizzle-orm";

import { pushEach } from "@stll/collections";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { declareFingerprintFields } from "@stll/errors";

import { organization } from "@/api/db/auth-schema";
import { chatThreads, pendingUploads, userFiles } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { envBase } from "@/api/env-base";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { objectKeyOwner } from "@/api/lib/files/object-key-owner";
import { openOrganizationFileDeletionDb } from "@/api/lib/files/organization-file-deletion-db";
import type { OrganizationFileDeletionDb } from "@/api/lib/files/organization-file-deletion-db";
import { OrganizationFileUsageError } from "@/api/lib/files/organization-file-usage";
import { deleteS3ObjectWithSignal } from "@/api/lib/s3";
import {
  brandPersistedOrganizationId,
  brandPersistedPendingUploadId,
} from "@/api/lib/safe-id-boundaries";
import type { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { retainedObjectsAcross } from "@/api/lib/workspaces/legal-holds/holds";

type DeleteOrganizationFileOptions = {
  fileUsageDb?: OrganizationFileDeletionDb;
};

export class DeleteOrganizationFileError extends TaggedError(
  "DeleteOrganizationFileError",
)<{
  message: string;
  stage: "storage" | "usage_removal";
  cause: OrganizationFileUsageError;
}> {
  static {
    declareFingerprintFields(this, ["stage"]);
  }
}

/** The key has no form this code writes, so no hold can be asked about it. */
class UnknownObjectKeyError extends TaggedError("UnknownObjectKeyError")<{
  message: string;
}> {}

const DELETE_CONCURRENCY = 50;
const DELETE_CHUNK_TIMEOUT_MS = 30_000;

type HeldObjects = NonNullable<
  Awaited<ReturnType<typeof retainedObjectsAcross>>
>;

/**
 * Delete what no hold keeps and name what one does. Confirmed deletes settle
 * together; failed or timed-out keys remain accounted. A held key delays only
 * itself: the others of its chunk, and later chunks, go.
 */
export const deleteUnheldOrganizationFiles = async (
  keys: string[],
  signal: AbortSignal,
  { fileUsageDb }: DeleteOrganizationFileOptions = {},
): Promise<Result<HeldObjects | null, OrganizationFileUsageError>> => {
  const uniqueKeys = [...new Set(keys)];
  const failures: unknown[] = [];
  const held: HeldObjects[] = [];
  for (const chunk of chunkItems(uniqueKeys, DELETE_CONCURRENCY)) {
    const settled = await deleteUnheldChunkAndRemoveUsage({
      keys: chunk,
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(DELETE_CHUNK_TIMEOUT_MS),
      ]),
      fileUsageDb,
    });
    if (settled.isErr()) {
      return Result.err(settled.error);
    }
    pushEach(failures, settled.value.failures);
    if (settled.value.held !== null) {
      held.push(settled.value.held);
    }
  }
  if (failures.length > 0) {
    return Result.err(
      new OrganizationFileUsageError({
        message: "Organization files could not be deleted",
        reason: "storage_unavailable",
        cause: failures.at(0),
      }),
    );
  }
  const first = held.at(0);
  return Result.ok(
    first === undefined
      ? null
      : {
          error: first.error,
          objectKeys: new Set(held.flatMap((chunk) => [...chunk.objectKeys])),
        },
  );
};

/** {@link deleteUnheldOrganizationFiles}, where a held key is an error. */
export const deleteOrganizationFilesWithSignal = async (
  ...args: Parameters<typeof deleteUnheldOrganizationFiles>
): Promise<Result<void, OrganizationFileUsageError | LegalHoldActiveError>> => {
  const deleted = await deleteUnheldOrganizationFiles(...args);
  if (deleted.isErr()) {
    return Result.err(deleted.error);
  }
  return deleted.value === null
    ? Result.ok(undefined)
    : Result.err(deleted.value.error);
};

/** Delete a stored organization file, then remove its committed byte count. */
export const deleteOrganizationFileWithSignal = async (
  key: string,
  signal: AbortSignal,
  { fileUsageDb }: DeleteOrganizationFileOptions = {},
): Promise<
  Result<void, DeleteOrganizationFileError | LegalHoldActiveError>
> => {
  const checked = await deleteUnheldObjectChunk({
    keys: [key],
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(DELETE_CHUNK_TIMEOUT_MS),
    ]),
    fileUsageDb,
  });
  if (checked.isErr()) {
    return Result.err(
      new DeleteOrganizationFileError({
        message: "Organization files could not be deleted",
        stage: "storage",
        cause: checked.error,
      }),
    );
  }
  if (checked.value.held !== null) {
    return Result.err(checked.value.held.error);
  }
  const deletion = checked.value.deletions.at(0);
  if (deletion?.status === "rejected") {
    return Result.err(
      new DeleteOrganizationFileError({
        message: "Organization files could not be deleted",
        stage: "storage",
        cause: new OrganizationFileUsageError({
          message: "Organization files could not be deleted",
          reason: "storage_unavailable",
          cause: deletion.reason,
        }),
      }),
    );
  }
  if (!envBase.FEATURE_FILE_USAGE_LIMITS) {
    return Result.ok(undefined);
  }
  const { removeOrganizationFileBytes } =
    await import("@/api/lib/files/organization-file-usage");
  const removed = await removeOrganizationFileBytes(key, fileUsageDb);
  if (Result.isError(removed)) {
    return Result.err(
      new DeleteOrganizationFileError({
        message: "Organization file usage could not be removed",
        stage: "usage_removal",
        cause: removed.error,
      }),
    );
  }
  return Result.ok();
};

/**
 * One storage chunk: delete its unheld objects under the legal-hold fence,
 * then remove the usage of the keys whose deletes settled, so a later chunk's
 * failure cannot leave earlier deleted bytes counted.
 */
const deleteUnheldChunkAndRemoveUsage = async (
  options: DeleteUnheldObjectChunkOptions,
): Promise<
  Result<
    { failures: unknown[]; held: HeldObjects | null },
    OrganizationFileUsageError
  >
> => {
  const checked = await deleteUnheldObjectChunk(options);
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  const deletedKeys = checked.value.deletions.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  const { removeOrganizationFilesBytes } =
    await import("@/api/lib/files/organization-file-usage");
  const removed = await removeOrganizationFilesBytes(
    deletedKeys,
    options.fileUsageDb,
  );
  if (Result.isError(removed)) {
    return Result.err(removed.error);
  }
  const failures: unknown[] = [];
  for (const result of checked.value.deletions) {
    if (result.status === "rejected") {
      const reason: unknown = result.reason;
      failures.push(reason);
    }
  }
  return Result.ok({ failures, held: checked.value.held });
};

type DeleteUnheldObjectChunkOptions = {
  keys: string[];
  signal: AbortSignal;
  fileUsageDb: DeleteOrganizationFileOptions["fileUsageDb"];
};

type KeyOwners = {
  organizationIds: SafeId<"organization">[];
  /** Keys whose owner nothing names: neither their form nor a row. */
  unknownKeys: ReadonlySet<string>;
};

/** The organizations whose holds can keep one of the keys. */
const readKeyOwners = async (
  tx: Transaction,
  keys: readonly string[],
): Promise<KeyOwners> => {
  const owners = keys.map((key) => ({ key, owner: objectKeyOwner(key) }));
  const ownerIds = [
    ...new Set(
      owners.flatMap(({ owner }) =>
        owner.type === "owned" ? [owner.ownerId] : [],
      ),
    ),
  ];
  const legacyUploadIds = owners.flatMap(({ owner }) =>
    owner.type === "legacy-upload"
      ? [brandPersistedPendingUploadId(owner.uploadId)]
      : [],
  );
  const organizations =
    ownerIds.length === 0
      ? []
      : await tx
          .select({ id: organization.id })
          .from(organization)
          .where(inArray(organization.id, ownerIds));
  const attachmentOwners =
    ownerIds.length === 0
      ? []
      : await tx
          .selectDistinct({ id: chatThreads.organizationId })
          .from(userFiles)
          .innerJoin(chatThreads, eq(chatThreads.id, userFiles.threadId))
          .innerJoin(
            sql`unnest(ARRAY[${sql.join(
              keys.map((key) => sql`${key}`),
              sql`, `,
            )}]::text[]) requested_keys(object_key)`,
            sql`${userFiles.s3Key} = requested_keys.object_key OR (${userFiles.thumbnailFileId} = split_part(split_part(requested_keys.object_key, '/', 2), '.', 1) AND (split_part(requested_keys.object_key, '/', 1) = ${userFiles.userId} OR split_part(requested_keys.object_key, '/', 1) = ${chatThreads.organizationId}))`,
          );
  const uploadOwners =
    legacyUploadIds.length === 0
      ? []
      : await tx
          .selectDistinct({ id: pendingUploads.organizationId })
          .from(pendingUploads)
          .where(inArray(pendingUploads.id, legacyUploadIds));
  const known: ReadonlySet<string> = new Set(organizations.map(({ id }) => id));
  return {
    organizationIds: [
      ...organizations,
      ...attachmentOwners,
      ...uploadOwners,
    ].map(({ id }) => brandPersistedOrganizationId(id)),
    unknownKeys: new Set(
      owners.flatMap(({ key, owner }) =>
        owner.type === "unknown" ||
        // An owner that is gone left no hold: a held organization stays, and
        // so do the rows of an attachment a hold keeps.
        (owner.type === "owned" && !owner.idShaped && !known.has(owner.ownerId))
          ? [key]
          : [],
      ),
    ),
  };
};

// Keep the legal-hold fence until the storage request settles: a hold placed
// after a successful delete cannot claim bytes that were already withdrawn.
const deleteUnheldObjectChunk = async ({
  keys,
  signal,
  fileUsageDb,
}: DeleteUnheldObjectChunkOptions) => {
  const fenceDb = fileUsageDb ?? (await openOrganizationFileDeletionDb());
  return await Result.tryPromise({
    try: async () =>
      await withAggregateTransaction(fenceDb, async (tx) => {
        const { organizationIds, unknownKeys } = await readKeyOwners(tx, keys);
        // A copy made for download is kept by no hold, whatever its key says.
        const objectKeys = keys.filter(
          (key) => objectKeyOwner(key).type !== "export",
        );
        const held =
          objectKeys.length === 0
            ? null
            : await retainedObjectsAcross({ tx, organizationIds, objectKeys });
        const unheldKeys = keys.filter(
          (key) => held?.objectKeys.has(key) !== true,
        );
        const deletions: PromiseSettledResult<string>[] =
          await Promise.allSettled(
            unheldKeys
              .filter((key) => !unknownKeys.has(key))
              .map(async (key) => {
                await deleteS3ObjectWithSignal(key, signal);
                return key;
              }),
          );
        return {
          held,
          deletions: [
            ...deletions,
            ...unheldKeys
              .filter((key) => unknownKeys.has(key))
              .map(() => ({
                status: "rejected" as const,
                reason: new UnknownObjectKeyError({
                  message: "The object's key names no known owner",
                }),
              })),
          ],
        };
      }),
    catch: (cause) =>
      new OrganizationFileUsageError({
        message: "Organization files could not be deleted",
        reason: "storage_unavailable",
        cause,
      }),
  });
};
