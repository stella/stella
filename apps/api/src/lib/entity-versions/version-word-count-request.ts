import { panic, Result } from "better-result";
import { and, desc, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  documentProcessingRuns,
  entityVersions,
  fields,
  SCOPED_VERSION_WORD_COUNT_ENQUEUE,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";

type FileContent = Extract<FieldContent, { type: "file" }>;

type VersionWordCountRequest = VersionIdentity & {
  /** The version's own document, which the request names. */
  source: VersionWordCountFiles["current"];
};

type VersionIdentity = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  workspaceId: SafeId<"workspace">;
};

/** The stored documents one word count compares. */
export type VersionWordCountFiles = {
  current: { fieldId: SafeId<"field">; file: FileContent };
  previous: FileContent;
};

const readDocxField = async (
  tx: Pick<Transaction, "select">,
  { entityId, entityVersionId, workspaceId }: VersionIdentity,
): Promise<VersionWordCountFiles["current"] | null> => {
  // The join keeps a version withdrawn between two reads out of the count.
  const rows = await tx
    .select({ id: fields.id, content: fields.content })
    .from(fields)
    .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
    .where(
      and(
        eq(fields.entityVersionId, entityVersionId),
        eq(fields.workspaceId, workspaceId),
        eq(entityVersions.entityId, entityId),
        isNull(entityVersions.deletedAt),
      ),
    )
    .orderBy(fields.id)
    .limit(LIMITS.propertiesCount);
  for (const { id, content } of rows) {
    if (
      content.type === "file" &&
      content.mimeType === DOCX_MIME_TYPE &&
      !content.encrypted
    ) {
      return { fieldId: id, file: content };
    }
  }
  return null;
};

/**
 * The documents a version's word count compares: its own and its live
 * predecessor's. Null when there is nothing to count, because the version is
 * the first one, is withdrawn, or either side has no readable DOCX file. The
 * request and the count both decide by this, so a request exists exactly for
 * a version that can be counted.
 */
export const readVersionWordCountFiles = async (
  tx: Pick<Transaction, "select">,
  version: VersionIdentity,
): Promise<VersionWordCountFiles | null> => {
  const current = await readDocxField(tx, version);
  if (current === null) {
    return null;
  }
  const [counted] = await tx
    .select({ versionNumber: entityVersions.versionNumber })
    .from(entityVersions)
    .where(eq(entityVersions.id, version.entityVersionId))
    .limit(1);
  if (counted === undefined) {
    return null;
  }
  const [predecessor] = await tx
    .select({ id: entityVersions.id })
    .from(entityVersions)
    .where(
      and(
        eq(entityVersions.entityId, version.entityId),
        eq(entityVersions.workspaceId, version.workspaceId),
        lt(entityVersions.versionNumber, counted.versionNumber),
        isNull(entityVersions.deletedAt),
      ),
    )
    .orderBy(desc(entityVersions.versionNumber))
    .limit(1);
  if (predecessor === undefined) {
    return null;
  }
  const previous = await readDocxField(tx, {
    ...version,
    entityVersionId: predecessor.id,
  });
  return previous === null ? null : { current, previous: previous.file };
};

type RequestVersionWordCountOptions = VersionIdentity & {
  tx: Pick<Transaction, "insert" | "select">;
  organizationId: SafeId<"organization">;
};

const insertWordCountRequests = async (
  tx: Pick<Transaction, "insert">,
  organizationId: SafeId<"organization">,
  requests: readonly VersionWordCountRequest[],
): Promise<void> => {
  // audit: skip — a derived count of an audited version, no user change
  await tx
    .insert(documentProcessingRuns)
    .values(
      requests.map(({ source, ...version }) => ({
        ...SCOPED_VERSION_WORD_COUNT_ENQUEUE,
        id: createSafeId<"documentProcessingRun">(),
        fieldId: source.fieldId,
        organizationId,
        sourceFileId: source.file.id,
        sourceSha256Hex: source.file.sha256Hex,
        ...version,
      })),
    )
    .onConflictDoNothing({
      target: [
        documentProcessingRuns.organizationId,
        documentProcessingRuns.kind,
        documentProcessingRuns.entityVersionId,
        documentProcessingRuns.fieldId,
        documentProcessingRuns.sourceFileId,
        documentProcessingRuns.sourceSha256Hex,
        documentProcessingRuns.processorVersion,
      ],
    });
};

/**
 * Commit the request to count a version's words with the version itself, so
 * no crash can keep the version and lose its count. Asking again for the same
 * file changes nothing.
 */
export const requestVersionWordCount = async ({
  tx,
  organizationId,
  ...version
}: RequestVersionWordCountOptions): Promise<void> => {
  const files = await readVersionWordCountFiles(tx, version);
  if (files === null) {
    return;
  }
  await insertWordCountRequests(tx, organizationId, [
    { ...version, source: files.current },
  ]);
};

type FindUncountedVersionsOptions = {
  entityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
  /** Consecutive live versions of the document, newest first. */
  versions: readonly {
    id: SafeId<"entityVersion">;
    diffWordsAdded: number | null;
  }[];
  states: Awaited<ReturnType<typeof readVersionWordCountStates>>;
};

/**
 * The newest versions of a list nobody asked to count yet, at most a few per
 * opening. One that was ever asked for is left alone, whatever became of it.
 */
export const findUncountedVersions = async (
  tx: Pick<Transaction, "selectDistinctOn">,
  { entityId, workspaceId, versions, states }: FindUncountedVersionsOptions,
): Promise<VersionWordCountRequest[]> => {
  const candidates = versions.flatMap(({ id, diffWordsAdded }, index) => {
    const previous = versions.at(index + 1);
    return diffWordsAdded === null && !states.has(id) && previous !== undefined
      ? [{ id, previousId: previous.id }]
      : [];
  });
  if (candidates.length === 0) {
    return [];
  }
  const versionIds = [
    ...new Set(candidates.flatMap(({ id, previousId }) => [id, previousId])),
  ];
  const rows = await tx
    .selectDistinctOn([fields.entityVersionId], {
      id: fields.id,
      content: fields.content,
      versionId: fields.entityVersionId,
    })
    .from(fields)
    .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
    .where(
      and(
        inArray(fields.entityVersionId, versionIds),
        eq(fields.workspaceId, workspaceId),
        eq(entityVersions.entityId, entityId),
        isNull(entityVersions.deletedAt),
        sql`${fields.content}->>'type' = 'file'`,
        sql`${fields.content}->>'mimeType' = ${DOCX_MIME_TYPE}`,
        sql`${fields.content}->>'encrypted' IS DISTINCT FROM 'true'`,
      ),
    )
    .orderBy(fields.entityVersionId, fields.id)
    .limit(versionIds.length);
  const files = new Map<
    SafeId<"entityVersion">,
    VersionWordCountRequest["source"]
  >();
  for (const { id, content, versionId } of rows) {
    if (content.type === "file") {
      files.set(versionId, { fieldId: id, file: content });
    }
  }
  return candidates
    .flatMap(({ id, previousId }) => {
      const source = files.get(id);
      return source !== undefined && files.has(previousId)
        ? [{ entityId, entityVersionId: id, workspaceId, source }]
        : [];
    })
    .slice(0, LIMITS.versionWordCountsPerListMax);
};

type RequestUncountedVersionsOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  requests: readonly VersionWordCountRequest[];
};

/**
 * Ask for the counts {@link findUncountedVersions} found missing, in a
 * transaction of its own, so a refusal leaves the list that found them whole.
 */
export const requestUncountedVersions = async ({
  safeDb,
  organizationId,
  requests,
}: RequestUncountedVersionsOptions): Promise<Result<void, SafeDbError>> =>
  requests.length === 0
    ? Result.ok(undefined)
    : await safeDb(async (tx) => {
        await insertWordCountRequests(tx, organizationId, requests);
      });

type CarryVersionWordCountsOptions = {
  tx: Pick<Transaction, "insert" | "select">;
  organizationId: SafeId<"organization">;
  targetWorkspaceId: SafeId<"workspace">;
  transfers: readonly {
    sourceVersionId: SafeId<"entityVersion">;
    targetVersionId: SafeId<"entityVersion">;
  }[];
};

/**
 * A moved document is written under new version ids and its source rows are
 * deleted, their requests with them. Every count still owed, or given up, is
 * asked for again under the version that carries it on.
 */
export const carryVersionWordCounts = async ({
  tx,
  organizationId,
  targetWorkspaceId,
  transfers,
}: CarryVersionWordCountsOptions): Promise<void> => {
  if (transfers.length === 0) {
    return;
  }
  const targetOf = new Map(
    transfers.map(({ sourceVersionId, targetVersionId }) => [
      sourceVersionId,
      targetVersionId,
    ]),
  );
  const owed = await tx
    .selectDistinct({ versionId: documentProcessingRuns.entityVersionId })
    .from(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.organizationId, organizationId),
        eq(documentProcessingRuns.kind, SCOPED_VERSION_WORD_COUNT_ENQUEUE.kind),
        ne(documentProcessingRuns.status, "succeeded"),
        inArray(documentProcessingRuns.entityVersionId, [...targetOf.keys()]),
      ),
    )
    .limit(transfers.length);
  if (owed.length === 0) {
    return;
  }
  const targets = await tx
    .select({ id: entityVersions.id, entityId: entityVersions.entityId })
    .from(entityVersions)
    .where(
      and(
        inArray(
          entityVersions.id,
          owed.map(
            ({ versionId }) =>
              targetOf.get(versionId) ?? panic("A moved version has a target"),
          ),
        ),
        isNull(entityVersions.deletedAt),
      ),
    )
    .limit(owed.length);
  for (const { id, entityId } of targets) {
    // db-await-in-loop: only versions whose count is still owed, usually none
    await requestVersionWordCount({
      tx,
      entityId,
      entityVersionId: id,
      organizationId,
      workspaceId: targetWorkspaceId,
    });
  }
};

/**
 * What became of a version's word count. `pending` is counted sooner or
 * later; `failed` is not tried again, so its numbers stay unknown.
 */
export type VersionWordCountState = "counted" | "pending" | "failed";

type ReadVersionWordCountStatesOptions = {
  workspaceId: SafeId<"workspace">;
  versionIds: readonly SafeId<"entityVersion">[];
};

/**
 * The state of each version a count was asked for; the rest have no entry. It
 * is null when the version or its predecessor was gone before the count.
 */
export const readVersionWordCountStates = async (
  tx: Pick<Transaction, "selectDistinctOn">,
  { workspaceId, versionIds }: ReadVersionWordCountStatesOptions,
): Promise<Map<SafeId<"entityVersion">, VersionWordCountState | null>> => {
  if (versionIds.length === 0) {
    return new Map();
  }
  const runs = await tx
    .selectDistinctOn([documentProcessingRuns.entityVersionId], {
      versionId: documentProcessingRuns.entityVersionId,
      status: documentProcessingRuns.status,
      nextAttemptAt: documentProcessingRuns.nextAttemptAt,
    })
    .from(documentProcessingRuns)
    .where(
      and(
        inArray(documentProcessingRuns.entityVersionId, versionIds),
        eq(documentProcessingRuns.workspaceId, workspaceId),
        eq(documentProcessingRuns.kind, SCOPED_VERSION_WORD_COUNT_ENQUEUE.kind),
      ),
    )
    .orderBy(
      documentProcessingRuns.entityVersionId,
      desc(documentProcessingRuns.createdAt),
    )
    .limit(versionIds.length);
  const states = new Map<
    SafeId<"entityVersion">,
    VersionWordCountState | null
  >();
  for (const { versionId, status, nextAttemptAt } of runs) {
    switch (status) {
      case "succeeded":
        states.set(versionId, "counted");
        break;
      case "queued":
      case "running":
        states.set(versionId, "pending");
        break;
      case "failed":
        states.set(versionId, nextAttemptAt === null ? "failed" : "pending");
        break;
      case "cancelled":
        states.set(versionId, null);
        break;
      default:
        status satisfies never;
        panic(`Unhandled word count status: ${String(status)}`);
    }
  }
  return states;
};
