import { panic, Result } from "better-result";
import { and, count, eq, ilike, inArray } from "drizzle-orm";
import * as v from "valibot";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { pushEach } from "@stll/collections";
import { chunk as chunkItems } from "@stll/concurrency/chunk";

import { member } from "@/api/db/auth-schema";
import { resultTx } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  type fields,
  properties,
  propertyDependencies,
  workspaceContacts,
  workspaceMembers,
  workspaces,
  workspaceViews,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { Transaction } from "@/api/db/types";
import { organizationWorkspaceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  captureError,
  createErrorCapture,
  detached,
} from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  AVT_LAYOUT_DISCOVERY_FEATURE_ACCESS,
  avtViewAccessStatus,
  isAvtLayoutVisible,
} from "@/api/lib/auth/feature-access/view-eligibility";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  remapDependencyRefs,
  remapNodePropertyIds,
} from "@/api/lib/conditions/ast-utils";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { allocateEntityStamps } from "@/api/lib/document-counter";
import { enqueueDocumentProcessingRun } from "@/api/lib/document-processing-enqueue";
import { handoffCommittedDocumentProcessingRuns } from "@/api/lib/document-processing-handoff";
import {
  createSiblingNamePlan,
  type NamedEntityInsert,
} from "@/api/lib/entities/sibling-name-insert";
import {
  type CurrentVersionAssignment,
  insertEntityBatch,
} from "@/api/lib/entity-versions/insert-entity-batch";
import type { EntityVersionValues } from "@/api/lib/entity-versions/insert-entity-version";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { escapeLike } from "@/api/lib/escape-like";
import {
  abortCopyPublicationTransaction,
  copyOrganizationFilesForPublication,
  lockCopyPublicationIntentsInTransaction,
  retirePublishedCopyIntentsInTransaction,
} from "@/api/lib/files/copy-organization-files";
import { deleteOrganizationFilesWithSignal } from "@/api/lib/files/delete-organization-file";
import { THUMBNAIL_MIME_TYPE } from "@/api/lib/files/image-derivative";
import type {
  CheckedFileCopy,
  OrganizationFileUsageError,
} from "@/api/lib/files/organization-file-usage";
import { createFileKey } from "@/api/lib/files/utils";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import type { HandlerRequestReceipt } from "@/api/lib/idempotency/request-receipts";
import { LIMITS } from "@/api/lib/limits";
import {
  allocateMatterReference,
  DEFAULT_MATTER_NUMBER_PADDING,
  DEFAULT_MATTER_NUMBER_PATTERN,
} from "@/api/lib/matter-reference";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { requireComputedColumnInputs } from "@/api/lib/properties/computed-column-input";
import { computedColumnInputHandlerError } from "@/api/lib/properties/computed-column-input-handler-error";
import {
  assertPropertyDependencyReadWithinLimit,
  propertyDependencyReadLimit,
} from "@/api/lib/properties/dependency-limits";
import {
  copyObject,
  headObject,
  S3ObjectMissingError,
  type S3PresignError,
} from "@/api/lib/s3-presign";
import {
  nativeExtractionRunRequestForFields,
  requestNativeExtractionRuns,
  SEARCH_INDEX_OWNER,
} from "@/api/lib/search/process-extraction";
import type {
  NativeExtractionRunRequest,
  SearchIndexOwner,
} from "@/api/lib/search/process-extraction";
import {
  flushEntitySearchRepairs,
  flushWorkspaceSearchRepairs,
} from "@/api/lib/search/projection-repair-flush";
import {
  enqueueEntitySearchRepairs,
  enqueueWorkspaceSearchRepairs,
} from "@/api/lib/search/projection-repair-queue";
import { findExtractionFileFieldRow } from "@/api/lib/search/types";
import type { ViewLayout } from "@/api/lib/views-schema";
import { parseStoredViewLayout } from "@/api/lib/views-schema";
import { portableLayout } from "@/api/lib/views/utils";
import { createWorkspaceInTransaction } from "@/api/lib/workspaces/create-workspace-row";
import { effectiveMatterVisibility } from "@/api/lib/workspaces/matter-visibility";

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  realtime: organizationWorkspaceRealtimeUpdates,
  contentDelivery: {
    type: "none",
    reason:
      "Copies stored content and returns operation metadata rather than file bytes.",
  },
  featureAccess: AVT_LAYOUT_DISCOVERY_FEATURE_ACCESS,
  description:
    "Copy a matter into a new one: its columns with their dependencies, " +
    "views, members, party contacts, client, billing reference, colour, and " +
    "lead. With includeContent true its documents, folders, tasks, and their " +
    "stored files are copied as well; with false the new matter starts " +
    "empty. The copy takes the organization's next matter number and its " +
    "name gains a numeric suffix when earlier copies exist. Refused once the " +
    "organization is at its matter limit. A repeat under the same " +
    "Idempotency-Key returns the first copy, or says that it is still running.",
  permissions: { workspace: ["create"] },
  mcp: {
    type: "capability",
    reason: "workflow_orchestration",
    consumesServices: true,
  },
  body: v.object({ includeContent: v.boolean() }),
  // Copying files can take minutes, too long for one transaction.
  idempotency: { type: "replay", commit: "handler" },
} satisfies WorkspaceHandlerConfig;

const FILE_COPY_CONCURRENCY = 4;

export type DuplicateWorkspaceDependencies = {
  cleanupCopiedS3Keys?: typeof cleanupCopiedS3Keys;
  copyWorkspaceFiles?: typeof copyWorkspaceFiles;
  enqueueDocumentProcessingRun: typeof enqueueDocumentProcessingRun;
  enqueueEntitySearchRepairs: typeof enqueueEntitySearchRepairs;
  enqueueWorkspaceSearchRepairs: typeof enqueueWorkspaceSearchRepairs;
  flushEntitySearchRepairs: typeof flushEntitySearchRepairs;
  flushWorkspaceSearchRepairs: typeof flushWorkspaceSearchRepairs;
  requestNativeExtractionRuns: typeof requestNativeExtractionRuns;
};

const defaultDuplicateWorkspaceDependencies = {
  enqueueDocumentProcessingRun,
  enqueueEntitySearchRepairs,
  enqueueWorkspaceSearchRepairs,
  flushEntitySearchRepairs,
  flushWorkspaceSearchRepairs,
  requestNativeExtractionRuns: async (options) =>
    await requestNativeExtractionRuns(options),
} satisfies DuplicateWorkspaceDependencies;

type FileCopy = {
  sourceFileId: string;
  targetFileId: string;
  mimeType: string;
};

const remapPropertyId = (
  propertyId: string,
  propertyIdMap: Map<string, SafeId<"property">>,
) => propertyIdMap.get(propertyId) ?? propertyId;

const remapLayout = (
  storedLayout: unknown,
  propertyIdMap: Map<string, SafeId<"property">>,
): ViewLayout => {
  const layout = parseStoredViewLayout(storedLayout);
  const remapFilters = layout.filters.map((node) =>
    remapNodePropertyIds(node, (id) => remapPropertyId(id, propertyIdMap)),
  );
  const remapSorts = layout.sorts.map((sort) => ({
    ...sort,
    propertyId: remapPropertyId(sort.propertyId, propertyIdMap),
  }));
  const base = {
    ...layout,
    filters: remapFilters,
    sorts: remapSorts,
    hiddenProperties: layout.hiddenProperties.map((id) =>
      remapPropertyId(id, propertyIdMap),
    ),
  };

  if (base.type === "table") {
    return {
      ...base,
      columnOrder: base.columnOrder.map((id) =>
        remapPropertyId(id, propertyIdMap),
      ),
      columnPinning: base.columnPinning.map((id) =>
        remapPropertyId(id, propertyIdMap),
      ),
      // A grouped table carries a groupByPropertyId; remap it like kanban so a
      // duplicated grouped table doesn't point at the source workspace's
      // property. Built-in groupings (_kind, _status) aren't in the map and pass
      // through unchanged.
      groupByPropertyId: base.groupByPropertyId
        ? remapPropertyId(base.groupByPropertyId, propertyIdMap)
        : undefined,
    };
  }

  if (base.type === "kanban") {
    return {
      ...base,
      groupByPropertyId: base.groupByPropertyId
        ? remapPropertyId(base.groupByPropertyId, propertyIdMap)
        : undefined,
      subgroupByPropertyId: base.subgroupByPropertyId
        ? remapPropertyId(base.subgroupByPropertyId, propertyIdMap)
        : undefined,
    };
  }

  if (base.type === "calendar") {
    return {
      ...base,
      datePropertyId: remapPropertyId(base.datePropertyId, propertyIdMap),
      endDatePropertyId: base.endDatePropertyId
        ? remapPropertyId(base.endDatePropertyId, propertyIdMap)
        : undefined,
      additionalDatePropertyIds: base.additionalDatePropertyIds?.map((id) =>
        remapPropertyId(id, propertyIdMap),
      ),
    };
  }

  if (base.type === "timeline") {
    return {
      ...base,
      startDatePropertyId: remapPropertyId(
        base.startDatePropertyId,
        propertyIdMap,
      ),
      endDatePropertyId: remapPropertyId(base.endDatePropertyId, propertyIdMap),
      groupByPropertyId: base.groupByPropertyId
        ? remapPropertyId(base.groupByPropertyId, propertyIdMap)
        : undefined,
    };
  }

  return portableLayout(base);
};

const collectFileCopies = (content: FieldContent): FileCopy[] => {
  if (content.type !== "file") {
    return [];
  }

  const copies: FileCopy[] = [
    {
      sourceFileId: content.id,
      targetFileId: Bun.randomUUIDv7(),
      mimeType: content.mimeType,
    },
  ];

  if (content.pdfFileId) {
    copies.push({
      sourceFileId: content.pdfFileId,
      targetFileId: Bun.randomUUIDv7(),
      mimeType: PDF_MIME_TYPE,
    });
  }

  if (content.thumbnailFileId) {
    copies.push({
      sourceFileId: content.thumbnailFileId,
      targetFileId: Bun.randomUUIDv7(),
      mimeType: THUMBNAIL_MIME_TYPE,
    });
  }

  return copies;
};

const collectUniqueFileCopies = (
  entitiesToCopy: {
    currentVersion?: { fields: { content: FieldContent }[] } | null;
  }[],
) => {
  const fileCopiesBySourceId = new Map<string, FileCopy>();

  for (const entity of entitiesToCopy) {
    const currentVersion =
      entity.currentVersion ?? panic("Entity is missing its current version");
    for (const field of currentVersion.fields) {
      for (const copy of collectFileCopies(field.content)) {
        if (fileCopiesBySourceId.has(copy.sourceFileId)) {
          continue;
        }
        fileCopiesBySourceId.set(copy.sourceFileId, copy);
      }
    }
  }

  return [...fileCopiesBySourceId.values()];
};

const remapFieldContent = (
  content: FieldContent,
  fileIdMap: Map<string, string>,
): FieldContent => {
  if (content.type !== "file") {
    return content;
  }

  return {
    ...content,
    id: fileIdMap.get(content.id) ?? content.id,
    pdfFileId: content.pdfFileId
      ? (fileIdMap.get(content.pdfFileId) ?? content.pdfFileId)
      : null,
    thumbnailFileId: content.thumbnailFileId
      ? (fileIdMap.get(content.thumbnailFileId) ?? content.thumbnailFileId)
      : null,
  };
};

const orderEntitiesForDuplicate = <
  TEntity extends { id: string; parentId: string | null },
>(
  entitiesToOrder: TEntity[],
) => {
  const entityIds = new Set(entitiesToOrder.map((entity) => entity.id));
  const childrenByParentId = new Map<string, TEntity[]>();
  const roots: TEntity[] = [];

  for (const entity of entitiesToOrder) {
    if (!entity.parentId || !entityIds.has(entity.parentId)) {
      roots.push(entity);
      continue;
    }

    const children = childrenByParentId.get(entity.parentId);
    if (children) {
      children.push(entity);
      continue;
    }
    childrenByParentId.set(entity.parentId, [entity]);
  }

  const ordered: TEntity[] = [];
  const visited = new Set<string>();
  const queue = [...roots];

  for (const entity of queue) {
    if (visited.has(entity.id)) {
      continue;
    }
    visited.add(entity.id);
    ordered.push(entity);
    const children = childrenByParentId.get(entity.id);
    if (children) {
      pushEach(queue, children);
    }
  }

  for (const entity of entitiesToOrder) {
    if (!visited.has(entity.id)) {
      ordered.push(entity);
    }
  }

  return ordered;
};

const copyWorkspaceFiles = async ({
  copiedS3Keys,
  copies,
  organizationId,
  sourceWorkspaceId,
  targetWorkspaceId,
}: {
  copiedS3Keys: string[];
  copies: FileCopy[];
  organizationId: SafeId<"organization">;
  sourceWorkspaceId: SafeId<"workspace">;
  targetWorkspaceId: SafeId<"workspace">;
}): Promise<
  Result<
    SafeId<"pendingUpload">[],
    S3ObjectMissingError | S3PresignError | OrganizationFileUsageError
  >
> => {
  const prepareFile = async (copy: FileCopy) => {
    const sourceKey = createFileKey({
      organizationId,
      workspaceId: sourceWorkspaceId,
      fileId: copy.sourceFileId,
      mimeType: copy.mimeType,
    });
    const targetKey = createFileKey({
      organizationId,
      workspaceId: targetWorkspaceId,
      fileId: copy.targetFileId,
      mimeType: copy.mimeType,
    });
    copiedS3Keys.push(targetKey);
    const source = isDeploymentFeatureEnabled("FEATURE_FILE_USAGE_LIMITS")
      ? await headObject(sourceKey)
      : Result.ok({ contentLength: 0 });
    if (Result.isError(source)) {
      return Result.err(source.error);
    }
    return Result.ok({
      organizationId,
      objectKey: targetKey,
      sizeBytes: source.value.contentLength,
      source: sourceKey,
    });
  };
  const prepared: Awaited<ReturnType<typeof prepareFile>>[] = [];
  for (const itemBatch of chunkItems(copies, FILE_COPY_CONCURRENCY)) {
    pushEach(prepared, await Promise.all(itemBatch.map(prepareFile)));
  }
  const inputs = Result.all(prepared);
  if (Result.isError(inputs)) {
    return Result.err(inputs.error);
  }
  const copied = await copyOrganizationFilesForPublication({
    inputs: inputs.value.map((input) => ({
      ...input,
      // The copy runs only inside the publication ledger's checked operation.
      copy: async (checked: CheckedFileCopy<string>) =>
        await copyObject(checked.source, checked.objectKey),
      cleanupScope: {
        type: "workspaces" as const,
        workspaces: [
          { id: targetWorkspaceId, state: "pending-publication" as const },
        ],
      },
    })),
    concurrency: FILE_COPY_CONCURRENCY,
  });
  if (Result.isError(copied)) {
    return Result.err(copied.error);
  }
  const completed = Result.all(copied.value.copies);
  if (Result.isError(completed)) {
    return Result.err(completed.error);
  }
  return Result.ok(
    copied.value.publicationIntents.flatMap(
      ({ cleanupIntentIds }) => cleanupIntentIds,
    ),
  );
};

const cleanupCopiedS3Keys = async ({
  copiedS3Keys,
  targetWorkspaceId,
}: {
  copiedS3Keys: string[];
  targetWorkspaceId: SafeId<"workspace">;
}) => {
  if (copiedS3Keys.length === 0) {
    return;
  }

  const cleanupResult = Result.flatten(
    await Result.tryPromise(
      async () =>
        await deleteOrganizationFilesWithSignal(
          copiedS3Keys,
          AbortSignal.timeout(10_000),
        ),
    ),
  );

  if (Result.isError(cleanupResult)) {
    captureError(
      cleanupResult.error,
      handlerErrorContext(
        "workspaces.cleanupCopiedS3Keys.cleanupResult_error",
        { targetWorkspaceId },
      ),
    );
  }
};

type DuplicatedDependency = typeof propertyDependencies.$inferInsert;
type DuplicatedProperty = Omit<typeof properties.$inferInsert, "tool"> & {
  tool: (typeof properties.$inferInsert)["tool"] | null;
};

/** "Name (n)" when earlier copies exist, else the original name. */
const duplicatedMatterName = (name: string, earlierCopies: number) =>
  earlierCopies > 0 ? `${name} (${earlierCopies})` : name;
/**
 * Every duplicated computed column keeps an input: copied edges stay, and a column
 * that arrives without one is wired by the computed-column input owner (or refused).
 */
const wireDuplicatedComputedInputs = ({
  newProperties,
  dependencies,
  workspaceId,
}: {
  newProperties: readonly DuplicatedProperty[];
  dependencies: readonly DuplicatedDependency[];
  workspaceId: DuplicatedDependency["workspaceId"];
}): Result<DuplicatedDependency[], HandlerError> => {
  const wired = [...dependencies];
  const candidates = newProperties.flatMap((candidate) =>
    candidate.id ? [{ id: candidate.id, content: candidate.content }] : [],
  );
  for (const property of newProperties) {
    if (property.tool?.type !== "ai-model") {
      continue;
    }
    if (!property.id) {
      panic("Duplicated property is missing its minted id");
    }
    const propertyId = property.id;
    const existingInputs = wired
      .filter((dependency) => dependency.propertyId === propertyId)
      .map(({ dependsOnPropertyId, condition }) => ({
        dependsOnPropertyId,
        condition: condition ?? null,
      }));
    const inputs = requireComputedColumnInputs({
      candidates,
      inputs: existingInputs,
    });
    if (Result.isError(inputs)) {
      return Result.err(computedColumnInputHandlerError(inputs.error));
    }
    if (existingInputs.length === 0) {
      pushEach(
        wired,
        inputs.value.map(({ dependsOnPropertyId, condition }) => ({
          id: createSafeId<"propertyDependency">(),
          workspaceId,
          propertyId,
          dependsOnPropertyId,
          condition,
        })),
      );
    }
  }
  return Result.ok(wired);
};

type CompleteReceiptOptions = {
  requestReceipt: HandlerRequestReceipt | undefined;
  workspaceId: SafeId<"workspace">;
};

/** A request without a key has no receipt to complete. */
const completeReceipt = async (
  tx: Transaction,
  { requestReceipt, workspaceId }: CompleteReceiptOptions,
): Promise<Result<void, HandlerError>> =>
  requestReceipt === undefined
    ? Result.ok(undefined)
    : await requestReceipt.complete(tx, { workspaceId });

type WrittenCopy = {
  workspaceId: SafeId<"workspace">;
  entityIds: Record<SearchIndexOwner, SafeId<"entity">[]>;
  nativeExtractionRunIds: SafeId<"documentProcessingRun">[];
};

type CopyCommit =
  | { status: "committed"; copy: WrittenCopy }
  | {
      status: "rolled-back" | "unknown";
      error: HandlerError | SafeDbError;
    };

/**
 * Run the transaction that writes the copy, and say whether it committed. A
 * failure after the callback has finished can be a commit whose answer was
 * lost; the new matter, read in a fresh transaction, proves that it was not.
 * Not finding it proves nothing, because the commit may still be under way.
 */
const commitCopy = async (
  safeDb: SafeDb,
  write: (tx: Transaction) => Promise<Result<WrittenCopy, HandlerError>>,
): Promise<CopyCommit> => {
  const finished: WrittenCopy[] = [];
  const result = await resultTx(safeDb, async (tx) => {
    // A retried callback starts afresh.
    finished.length = 0;
    const written = await write(tx);
    if (written.isOk()) {
      finished.push(written.value);
    }
    return written;
  });
  if (result.isOk()) {
    return { status: "committed", copy: result.value };
  }
  const copy = finished.at(0);
  if (copy === undefined) {
    return { status: "rolled-back", error: result.error };
  }
  const stored = await safeDb(
    async (tx) =>
      await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, copy.workspaceId))
        .limit(1),
  );
  return stored.isOk() && stored.value.length > 0
    ? { status: "committed", copy }
    : { status: "unknown", error: result.error };
};

export const createDuplicateWorkspace = (
  dependencies: DuplicateWorkspaceDependencies = defaultDuplicateWorkspaceDependencies,
) =>
  createSafeHandler(
    config,
    async function* ({
      safeDb,
      session,
      user,
      workspaceId: sourceWorkspaceId,
      body: { includeContent },
      recordAuditEvent,
      requestReceipt,
      featureAccessSnapshot,
    }) {
      const organizationId = session.activeOrganizationId;
      const avtAvailable =
        avtViewAccessStatus({
          snapshot: featureAccessSnapshot,
          organizationId,
          userId: user.id,
        }) === "available";
      const targetWorkspaceId = createSafeId<"workspace">();

      const snapshot = yield* Result.await(
        safeDb(async (tx) => {
          const workspace = await tx.query.workspaces.findFirst({
            where: { id: { eq: sourceWorkspaceId } },
            columns: {
              id: true,
              name: true,
              clientId: true,
              billingReference: true,
              color: true,
              leadUserId: true,
              visibility: true,
            },
          });

          if (!workspace) {
            return null;
          }

          const [
            workspaceProperties,
            propertyDependencyRows,
            views,
            members,
            contacts,
            sourceEntities,
          ] = await Promise.all([
            tx.query.properties.findMany({
              where: { workspaceId: { eq: sourceWorkspaceId } },
              orderBy: { createdAt: "asc" },
              limit: LIMITS.propertiesCount,
            }),
            tx.query.propertyDependencies.findMany({
              where: { workspaceId: { eq: sourceWorkspaceId } },
              limit: propertyDependencyReadLimit("perWorkspace"),
            }),
            tx.query.workspaceViews.findMany({
              where: { workspaceId: { eq: sourceWorkspaceId } },
              orderBy: { position: "asc" },
              limit: LIMITS.viewsCount,
            }),
            tx.query.workspaceMembers.findMany({
              where: { workspaceId: { eq: sourceWorkspaceId } },
              columns: { userId: true },
              limit: LIMITS.workspaceMembersCount,
            }),
            tx.query.workspaceContacts.findMany({
              where: { workspaceId: { eq: sourceWorkspaceId } },
              limit: LIMITS.workspaceContactsCount,
            }),
            includeContent
              ? tx.query.entities.findMany({
                  where: { workspaceId: { eq: sourceWorkspaceId } },
                  orderBy: { createdAt: "asc" },
                  limit: LIMITS.entitiesCount + 1,
                  with: {
                    currentVersion: {
                      columns: { id: true },
                      with: {
                        // Ascending field id is ascending creation order, which
                        // is the order `findExtractionFileField` requires: the
                        // copy must select the same file field for extraction
                        // that the source does. At most one field per property,
                        // so the limit is the structural bound, stated for the
                        // unbounded-read rule.
                        fields: {
                          columns: {
                            propertyId: true,
                            content: true,
                          },
                          orderBy: { id: "asc" },
                          limit: LIMITS.propertiesCount,
                        },
                      },
                    },
                  },
                })
              : Promise.resolve([]),
          ]);

          assertPropertyDependencyReadWithinLimit(
            propertyDependencyRows.length,
            "perWorkspace",
          );

          return {
            workspace,
            properties: workspaceProperties,
            dependencies: propertyDependencyRows,
            views: views.filter((view) =>
              isAvtLayoutVisible(
                view.layout,
                avtAvailable ? "available" : "unavailable",
              ),
            ),
            members,
            contacts,
            entities: sourceEntities,
          };
        }),
      );

      if (!snapshot) {
        return Result.err(
          new HandlerError({ status: 404, message: "Workspace not found" }),
        );
      }

      // Checked before anything is written: the snapshot already carries the
      // count, so the source size never has to reach the write transaction.
      if (snapshot.entities.length > LIMITS.entitiesCount) {
        return Result.err(
          new HandlerError({ status: 400, message: "Entities limit reached" }),
        );
      }

      const fileCopies = collectUniqueFileCopies(snapshot.entities);
      const fileIdMap = new Map(
        fileCopies.map((copy) => [copy.sourceFileId, copy.targetFileId]),
      );
      const copiedS3Keys: string[] = [];
      let copyCleanupIntentIds: SafeId<"pendingUpload">[] = [];

      if (includeContent) {
        const copyFiles = dependencies.copyWorkspaceFiles ?? copyWorkspaceFiles;
        const copyResult = Result.flatten(
          await Result.tryPromise(
            async () =>
              await copyFiles({
                copiedS3Keys,
                copies: fileCopies,
                organizationId,
                sourceWorkspaceId,
                targetWorkspaceId,
              }),
          ),
        );

        if (Result.isError(copyResult)) {
          await (dependencies.cleanupCopiedS3Keys ?? cleanupCopiedS3Keys)({
            copiedS3Keys,
            targetWorkspaceId,
          });
          return Result.err(
            new HandlerError({
              status: S3ObjectMissingError.is(copyResult.error) ? 404 : 500,
              message: S3ObjectMissingError.is(copyResult.error)
                ? "Matter file not found"
                : "Failed to copy matter files",
              cause: copyResult.error,
            }),
          );
        }
        copyCleanupIntentIds = copyResult.value;
      }

      // Every rejection below is an err, which `commitCopy` rolls back: a
      // committed partial matter would leave rows pointing at the objects the
      // caller deletes on failure.
      const commit = await commitCopy(safeDb, async (tx) => {
        abortCopyPublicationTransaction(
          await lockCopyPublicationIntentsInTransaction({
            intentIds: copyCleanupIntentIds,
            organizationId,
            pendingWorkspaceIds: [targetWorkspaceId],
            tx,
            workspaceIds: [targetWorkspaceId],
            workspaceMode: "update",
          }),
        );
        const [countResult, duplicatedNames, settings, orgMembers] =
          await Promise.all([
            tx
              .select({ total: count() })
              .from(workspaces)
              .where(eq(workspaces.organizationId, organizationId)),
            tx
              .select({ name: workspaces.name })
              .from(workspaces)
              .where(
                and(
                  eq(workspaces.organizationId, organizationId),
                  ilike(
                    workspaces.name,
                    `${escapeLike(snapshot.workspace.name)}%`,
                  ),
                ),
              ),
            tx.query.organizationSettings.findFirst({
              where: { organizationId: { eq: organizationId } },
              columns: {
                matterNumberPattern: true,
                matterNumberPadding: true,
              },
            }),
            snapshot.members.length > 0
              ? tx
                  .select({ userId: member.userId })
                  .from(member)
                  .where(
                    and(
                      eq(member.organizationId, organizationId),
                      inArray(
                        member.userId,
                        snapshot.members.map((m) => m.userId),
                      ),
                    ),
                  )
                  // Same order as organization removal's membership locks.
                  .orderBy(member.userId)
                  .limit(snapshot.members.length)
                  .for("key share")
              : Promise.resolve([]),
          ]);

        const activeCount = countResult.at(0)?.total ?? 0;
        if (activeCount >= LIMITS.workspacesCount) {
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Workspaces limit reached",
            }),
          );
        }

        if (orgMembers.length !== snapshot.members.length) {
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Some users are not members of this organization",
            }),
          );
        }

        const newName = duplicatedMatterName(
          snapshot.workspace.name,
          duplicatedNames.length,
        );
        const pattern =
          settings?.matterNumberPattern ?? DEFAULT_MATTER_NUMBER_PATTERN;
        const padding =
          settings?.matterNumberPadding ?? DEFAULT_MATTER_NUMBER_PADDING;
        const now = new Date();
        const referenceResult = await allocateMatterReference({
          tx,
          organizationId,
          pattern,
          now,
          padding,
        });

        if (Result.isError(referenceResult)) {
          return Result.err(referenceResult.error);
        }
        const reference = referenceResult.value;

        await createWorkspaceInTransaction(tx, {
          id: targetWorkspaceId,
          clientId: snapshot.workspace.clientId,
          billingReference: snapshot.workspace.billingReference,
          color: snapshot.workspace.color,
          leadUserId: snapshot.workspace.leadUserId,
          name: newName,
          reference,
          // The copy is visible to the same people as the original.
          visibility: effectiveMatterVisibility(snapshot.workspace),
        });

        if (snapshot.members.length > 0) {
          await tx
            .insert(workspaceMembers)
            .values(
              snapshot.members.map((workspaceMember) => ({
                workspaceId: targetWorkspaceId,
                userId: workspaceMember.userId,
              })),
            )
            .onConflictDoNothing({
              target: [workspaceMembers.workspaceId, workspaceMembers.userId],
            });
        }

        const propertyIdMap = new Map<string, SafeId<"property">>();
        let newProperties: (typeof properties.$inferInsert)[] = [];
        if (snapshot.properties.length > 0) {
          newProperties = snapshot.properties.map((property) => {
            const id = createSafeId<"property">();
            propertyIdMap.set(property.id, id);
            return {
              id,
              workspaceId: targetWorkspaceId,
              name: property.name,
              status: property.status,
              content: property.content,
              tool: property.tool,
              system: property.system,
              kinds: property.kinds,
              role: property.role,
            };
          });
          await tx.insert(properties).values(newProperties);
        }

        const newDependencies = snapshot.dependencies
          .map((dependency) => {
            const propertyId = propertyIdMap.get(dependency.propertyId);
            // Remaps the edge and the gate condition together so the copy can't
            // remap one without the other; null when the edge endpoint is gone.
            const refs = remapDependencyRefs(
              {
                dependsOnPropertyId: dependency.dependsOnPropertyId,
                condition: dependency.condition,
              },
              (id) => propertyIdMap.get(id),
            );
            if (!propertyId || !refs) {
              return null;
            }
            return {
              id: createSafeId<"propertyDependency">(),
              workspaceId: targetWorkspaceId,
              propertyId,
              dependsOnPropertyId: refs.dependsOnPropertyId,
              condition: refs.condition,
            };
          })
          .filter((dependency) => dependency !== null);

        const wiredDependencies = wireDuplicatedComputedInputs({
          newProperties,
          dependencies: newDependencies,
          workspaceId: targetWorkspaceId,
        });
        if (Result.isError(wiredDependencies)) {
          return Result.err(wiredDependencies.error);
        }
        if (wiredDependencies.value.length > 0) {
          await tx.insert(propertyDependencies).values(wiredDependencies.value);
        }

        if (snapshot.views.length > 0) {
          await tx.insert(workspaceViews).values(
            snapshot.views.map((view) => ({
              id: createSafeId<"workspaceView">(),
              workspaceId: targetWorkspaceId,
              name: view.name,
              layout: remapLayout(view.layout, propertyIdMap),
              position: view.position,
            })),
          );
        }

        if (snapshot.contacts.length > 0) {
          await tx.insert(workspaceContacts).values(
            snapshot.contacts.map((contact) => ({
              id: createSafeId<"workspaceContact">(),
              organizationId,
              workspaceId: targetWorkspaceId,
              contactId: contact.contactId,
              role: contact.role,
              isPrimary: contact.isPrimary,
              notes: contact.notes,
            })),
          );
        }

        const entityIdMap = new Map<string, SafeId<"entity">>();
        // Split by which mechanism owns each copy's search projection, so every
        // duplicated entity is covered exactly once: a durable extraction run
        // indexes the documents it extracts, and a dirty mark committed with
        // this transaction covers everything else.
        const duplicatedEntityIds: Record<
          SearchIndexOwner,
          SafeId<"entity">[]
        > = {
          [SEARCH_INDEX_OWNER.durableExtraction]: [],
          [SEARCH_INDEX_OWNER.searchMark]: [],
        };
        const nativeExtractionRequests: NativeExtractionRunRequest[] = [];
        const entitiesToDuplicate = orderEntitiesForDuplicate(
          snapshot.entities,
        );

        if (includeContent && entitiesToDuplicate.length > 0) {
          // The document rows are known before the duplicate starts, so the
          // whole run of sequence numbers is allocated in one counter upsert
          // plus one reference read instead of two statements per document.
          // The filter keeps duplicate order, so each document consumes the
          // stamp for its own position.
          const documentStamps = await allocateEntityStamps({
            tx,
            workspaceId: targetWorkspaceId,
            count: entitiesToDuplicate.filter(
              (source) => source.kind === "document",
            ).length,
          });
          let nextStampIndex = 0;
          // Ids are minted here and parents resolve from `entityIdMap`, so the
          // loop only builds rows and `insertEntityBatch` writes them after it;
          // `orderEntitiesForDuplicate` puts parents first.
          const entityRows: NamedEntityInsert[] = [];
          const resolvePlannedName = await createSiblingNamePlan({
            tx,
            workspaceId: targetWorkspaceId,
          });
          const versionRows: EntityVersionValues[] = [];
          const currentVersions: CurrentVersionAssignment[] = [];
          const fieldRows: (typeof fields.$inferInsert)[] = [];

          for (const source of entitiesToDuplicate) {
            if (!source.currentVersion) {
              return Result.err(
                new HandlerError({
                  status: 400,
                  message: "Entity has no current version",
                }),
              );
            }

            const newEntityId = createSafeId<"entity">();
            const newVersionId = createSafeId<"entityVersion">();
            const entityStamp =
              source.kind === "document"
                ? (documentStamps.at(nextStampIndex++) ??
                  panic(
                    "Fewer document stamps allocated than documents copied",
                  ))
                : null;
            const newParentId = source.parentId
              ? (entityIdMap.get(source.parentId) ?? null)
              : null;

            const resolvedName = resolvePlannedName({
              parentId: newParentId,
              name: source.name,
              kind: source.kind,
            });
            const primaryFile = findExtractionFileFieldRow(
              source.currentVersion.fields,
            );
            entityRows.push({
              id: newEntityId,
              workspaceId: targetWorkspaceId,
              kind: source.kind,
              parentId: newParentId,
              name: resolvedName.name,
              createdBy: user.id,
              lastEditedBy: user.id,
              docSequence: entityStamp?.docSequence ?? null,
              status: source.status,
              priority: source.priority,
              dueDate: source.dueDate,
              agendaKind: source.agendaKind,
              startAt: source.startAt,
              endAt: source.endAt,
              occurredAt: source.occurredAt,
              remindAt: source.remindAt,
              allDay: source.allDay,
              timeZone: source.timeZone,
              location: source.location,
              onlineMeetingUrl: source.onlineMeetingUrl,
              availability: source.availability,
              sensitivity: source.sensitivity,
              organizer: source.organizer,
              attendees: source.attendees,
              recurrence: source.recurrence,
              agendaSource: source.agendaSource,
              externalSource: null,
              externalId: null,
              externalChangeKey: null,
              externalICalUid: null,
              externalData: null,
              readOnly: false,
              sortOrder: source.sortOrder,
              metadata: source.metadata,
            });

            versionRows.push({
              id: newVersionId,
              workspaceId: targetWorkspaceId,
              entityId: newEntityId,
              versionNumber: 1,
              stamp: entityStamp?.stamp ?? null,
              createdBy: user.id,
            });
            currentVersions.push({
              entityId: newEntityId,
              versionId: newVersionId,
            });

            const newFields = source.currentVersion.fields.flatMap((field) => {
              const propertyId = propertyIdMap.get(field.propertyId);
              if (!propertyId) {
                return [];
              }
              return [
                {
                  id: createSafeId<"field">(),
                  workspaceId: targetWorkspaceId,
                  propertyId,
                  entityVersionId: newVersionId,
                  content: remapFieldContent(
                    primaryFile !== null && field === primaryFile
                      ? {
                          ...primaryFile.content,
                          fileName: resolvedName.fileName,
                        }
                      : field.content,
                    fileIdMap,
                  ),
                },
              ];
            });
            pushEach(fieldRows, newFields);

            entityIdMap.set(source.id, newEntityId);
            // IDs are minted in source field order, so the transactional run
            // uses the same selected file the post-commit processor would read.
            const extractionRequest = nativeExtractionRunRequestForFields({
              entityId: newEntityId,
              entityVersionId: newVersionId,
              fields: newFields,
              organizationId,
              workspaceId: targetWorkspaceId,
            });
            if (extractionRequest === null) {
              duplicatedEntityIds[SEARCH_INDEX_OWNER.searchMark].push(
                newEntityId,
              );
            } else {
              duplicatedEntityIds[SEARCH_INDEX_OWNER.durableExtraction].push(
                newEntityId,
              );
              nativeExtractionRequests.push(extractionRequest);
            }
          }

          await insertEntityBatch({
            tx,
            entityRows,
            versionRows,
            stampOrigin: "issued",
            currentVersions,
            fieldRows,
          });
        }

        await recordAuditEvent(tx, {
          workspaceId: targetWorkspaceId,
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
          resourceId: targetWorkspaceId,
          changes: {
            created: {
              old: { sourceWorkspaceId, includeContent },
              new: { name: newName, reference },
            },
          },
        });

        await dependencies.enqueueEntitySearchRepairs(tx, [
          ...duplicatedEntityIds[SEARCH_INDEX_OWNER.searchMark],
          ...duplicatedEntityIds[SEARCH_INDEX_OWNER.durableExtraction],
        ]);
        const nativeExtractionRunIds =
          await dependencies.requestNativeExtractionRuns({
            requests: nativeExtractionRequests,
            tx,
          });
        await dependencies.enqueueWorkspaceSearchRepairs(tx, [
          targetWorkspaceId,
        ]);
        abortCopyPublicationTransaction(
          await retirePublishedCopyIntentsInTransaction({
            intentIds: copyCleanupIntentIds,
            organizationId,
            tx,
            workspaceIds: [targetWorkspaceId],
          }),
        );

        // Last: from here on a repeat of this request answers with this matter.
        const completed = await completeReceipt(tx, {
          requestReceipt,
          workspaceId: targetWorkspaceId,
        });
        return completed.map(() => ({
          workspaceId: targetWorkspaceId,
          entityIds: duplicatedEntityIds,
          nativeExtractionRunIds,
        }));
      });

      switch (commit.status) {
        case "committed":
          break;
        case "rolled-back":
          // No target matter exists, so every object copied for it is an
          // orphan and the whole set goes back.
          await (dependencies.cleanupCopiedS3Keys ?? cleanupCopiedS3Keys)({
            copiedS3Keys,
            targetWorkspaceId,
          });
          return Result.err(commit.error);
        case "unknown":
          // The objects stay for their cleanup intents, which a committed
          // copy has retired and a rolled back one has not.
          return Result.err(commit.error);
        default:
          commit satisfies never;
          return panic("Unknown matter copy commit");
      }
      const { copy: writtenCopy } = commit;

      // These post-commit calls only accelerate work the transaction already
      // made durable: projection marks and immutable-source extraction runs.
      afterCommit(() => {
        detached(
          async () =>
            dependencies
              .flushWorkspaceSearchRepairs([writtenCopy.workspaceId])
              .catch(
                createErrorCapture(
                  handlerErrorContext("matterDuplicate.flushMatterSearch"),
                ),
              ),
          "workspaces-duplicate.flush-workspace-search-repairs",
        );
      });
      afterCommit(() => {
        detached(
          async () =>
            dependencies
              .flushEntitySearchRepairs([
                ...writtenCopy.entityIds[SEARCH_INDEX_OWNER.searchMark],
                ...writtenCopy.entityIds[SEARCH_INDEX_OWNER.durableExtraction],
              ])
              .catch(
                createErrorCapture(
                  handlerErrorContext("matterDuplicate.flushEntitySearch"),
                ),
              ),
          "workspaces-duplicate.flush-entity-search-repairs",
        );
      });

      detached(
        async () =>
          handoffCommittedDocumentProcessingRuns({
            enqueue: dependencies.enqueueDocumentProcessingRun,
            runIds: writtenCopy.nativeExtractionRunIds,
          }).catch(
            createErrorCapture(
              handlerErrorContext(
                "createDuplicateWorkspace.handoffCommittedDocumentProcessingRuns",
              ),
            ),
          ),
        "workspaces-duplicate.handoff-committed-document-processing-runs",
      );

      return Result.ok({ workspaceId: writtenCopy.workspaceId });
    },
  );

const duplicateWorkspace = createDuplicateWorkspace();

export default duplicateWorkspace;
