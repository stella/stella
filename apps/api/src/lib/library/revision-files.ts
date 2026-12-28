/**
 * The files a revision of a library edition is made of. Every revision is
 * recorded here, together with its complete list of files, and a later
 * revision is built from that list.
 */
import { panic } from "better-result";
import { and, asc, desc, eq, isNull, max, notExists, sql } from "drizzle-orm";

import {
  libraryEditions,
  libraryIngestionJobs,
  libraryRevisionParts,
  libraryRevisions,
  librarySections,
  librarySourceFiles,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { lockLibraryEdition } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import type { FileKey } from "@/api/lib/file-key";

import { logicalPartIdAt } from "./logical-part-id";

const MAX_LISTED_FILES = 200;

type EditionScope = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
};

type AuditedEditionScope = EditionScope & { recordAuditEvent: AuditRecorder };

type RevisionPart = {
  sourceFileId: SafeId<"librarySourceFile">;
  logicalPartId: string;
  partLabel: string;
  volumeLabel: string | null;
};

export type ListedRevisionFile = RevisionPart & {
  objectKey: FileKey;
  sha256Hex: string;
  mime: string;
  filename: string;
};

type NewSourceFile = Omit<
  typeof librarySourceFiles.$inferInsert,
  "createdAt" | "id" | "organizationId"
>;

type AddedRevisionPart = RevisionPart & { source: NewSourceFile };

type RecordLibraryRevisionOptions = AuditedEditionScope & {
  revisionId: SafeId<"libraryRevision">;
  /** Files of the revision this one replaces, in reading order. */
  keptParts: readonly RevisionPart[];
  /** New files, which follow the kept ones. */
  addedParts: readonly AddedRevisionPart[];
};

/** Stores a queued revision, its files and its reading job. */
export const recordLibraryRevision = async ({
  tx,
  organizationId,
  editionId,
  revisionId,
  keptParts,
  addedParts,
  recordAuditEvent,
}: RecordLibraryRevisionOptions) => {
  // Two revisions recorded at once take turns for their number.
  await lockLibraryEdition(tx, { organizationId, editionId });
  const [latest] = await tx
    .select({ revisionNumber: max(libraryRevisions.revisionNumber) })
    .from(libraryRevisions)
    .where(
      and(
        eq(libraryRevisions.editionId, editionId),
        eq(libraryRevisions.organizationId, organizationId),
      ),
    );

  // An edition read again brings no file of its own.
  if (addedParts.length > 0) {
    await tx.insert(librarySourceFiles).values(
      addedParts.map(({ source, sourceFileId }) => ({
        ...source,
        id: sourceFileId,
        organizationId,
      })),
    );
  }
  const [revision] = await tx
    .insert(libraryRevisions)
    .values({
      id: revisionId,
      organizationId,
      editionId,
      revisionNumber: (latest?.revisionNumber ?? 0) + 1,
      processorVersion: 1,
      parseStatus: "queued",
      citationStatus: "pending",
      toc: [],
    })
    .returning();
  await tx.insert(libraryRevisionParts).values(
    [...keptParts, ...addedParts].map(
      ({ sourceFileId, logicalPartId, partLabel, volumeLabel }, ordinal) => ({
        id: createSafeId<"libraryRevisionPart">(),
        organizationId,
        editionId,
        revisionId,
        sourceFileId,
        logicalPartId,
        ordinal,
        partLabel,
        volumeLabel,
      }),
    ),
  );
  const [job] = await tx
    .insert(libraryIngestionJobs)
    .values({
      id: createSafeId<"libraryIngestionJob">(),
      organizationId,
      editionId,
      revisionId,
      stage: "parse",
      status: "queued",
    })
    .returning();
  if (!revision || !job) {
    return panic("A library revision insert returned no row");
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
    resourceId: editionId,
    changes: {
      revisionRecorded: {
        old: null,
        new: {
          revisionId,
          keptFileIds: keptParts.map(({ sourceFileId }) => sourceFileId),
          addedFileIds: addedParts.map(({ sourceFileId }) => sourceFileId),
        },
      },
    },
  });
  return { revision, job };
};

const readListedFiles = async ({
  tx,
  organizationId,
  editionId,
  revisionId,
}: EditionScope & { revisionId: SafeId<"libraryRevision"> }) =>
  await readBounded(
    tx
      .select({
        sourceFileId: libraryRevisionParts.sourceFileId,
        logicalPartId: libraryRevisionParts.logicalPartId,
        partLabel: libraryRevisionParts.partLabel,
        volumeLabel: libraryRevisionParts.volumeLabel,
        objectKey: librarySourceFiles.objectKey,
        sha256Hex: librarySourceFiles.sha256Hex,
        mime: librarySourceFiles.mime,
        filename: librarySourceFiles.filename,
      })
      .from(libraryRevisionParts)
      .innerJoin(
        librarySourceFiles,
        and(
          eq(librarySourceFiles.id, libraryRevisionParts.sourceFileId),
          eq(
            librarySourceFiles.organizationId,
            libraryRevisionParts.organizationId,
          ),
        ),
      )
      .where(
        and(
          eq(libraryRevisionParts.organizationId, organizationId),
          eq(libraryRevisionParts.editionId, editionId),
          eq(libraryRevisionParts.revisionId, revisionId),
        ),
      )
      .orderBy(asc(libraryRevisionParts.ordinal)),
    MAX_LISTED_FILES,
  );

/** Whether the revision has a section that no listed file accounts for. */
const hasSectionOutsideListedFiles = async ({
  tx,
  organizationId,
  revisionId,
}: Omit<EditionScope, "editionId"> & {
  revisionId: SafeId<"libraryRevision">;
}) =>
  (
    await tx
      .select({ id: librarySections.id })
      .from(librarySections)
      .where(
        and(
          eq(librarySections.organizationId, organizationId),
          eq(librarySections.revisionId, revisionId),
          notExists(
            tx
              .select({ id: libraryRevisionParts.id })
              .from(libraryRevisionParts)
              .where(
                and(
                  eq(libraryRevisionParts.organizationId, organizationId),
                  eq(libraryRevisionParts.revisionId, revisionId),
                  eq(
                    libraryRevisionParts.sourceFileId,
                    librarySections.sourceFileId,
                  ),
                  eq(
                    libraryRevisionParts.logicalPartId,
                    librarySections.logicalPartId,
                  ),
                ),
              ),
          ),
        ),
      )
      .limit(1)
  ).length > 0;

/**
 * Lists the file of a first revision stored before revisions listed their
 * files. Only the form for a new edition stored such revisions, always from
 * exactly one file, which the edition itself describes; so the list is
 * complete. It runs when the list is first needed, because the release that
 * stopped storing such revisions still ran beside the one before it. It can
 * go once no first revision without a listed file is left.
 */
const listFileOfFirstRevision = async ({
  tx,
  organizationId,
  editionId,
  recordAuditEvent,
}: AuditedEditionScope) => {
  const [first] = await tx
    .select({
      revisionId: libraryRevisions.id,
      parseStatus: libraryRevisions.parseStatus,
      source: {
        // An edition stores the key its upload was given, as a file does.
        objectKey: sql<FileKey>`${libraryEditions.sourceObjectKey}`,
        scanState: libraryEditions.scanState,
        sha256Hex: libraryEditions.sourceSha256Hex,
        mime: libraryEditions.sourceMime,
        filename: libraryEditions.sourceFilename,
        byteSize: libraryEditions.sourceByteSize,
        createdBy: libraryEditions.createdBy,
        createdAt: libraryEditions.createdAt,
      },
    })
    .from(libraryRevisions)
    .innerJoin(
      libraryEditions,
      and(
        eq(libraryEditions.id, libraryRevisions.editionId),
        eq(libraryEditions.organizationId, libraryRevisions.organizationId),
      ),
    )
    .where(
      and(
        eq(libraryRevisions.organizationId, organizationId),
        eq(libraryRevisions.editionId, editionId),
        eq(libraryRevisions.revisionNumber, 1),
      ),
    )
    .limit(1);
  if (!first) {
    return null;
  }
  const { revisionId, parseStatus, source } = first;
  const scope = { tx, organizationId, editionId, revisionId };
  const listed = await readListedFiles(scope);
  if (listed.type === "overflow" || listed.rows.length > 0) {
    return { revisionId, parseStatus, listed };
  }
  const sourceFileId = createSafeId<"librarySourceFile">();
  const logicalPartId = logicalPartIdAt(0);
  await tx.insert(librarySourceFiles).values({
    ...source,
    id: sourceFileId,
    organizationId,
  });
  await tx.insert(libraryRevisionParts).values({
    id: createSafeId<"libraryRevisionPart">(),
    organizationId,
    editionId,
    revisionId,
    sourceFileId,
    logicalPartId,
    ordinal: 0,
    partLabel: source.filename,
    volumeLabel: null,
  });
  await tx
    .update(librarySections)
    .set({ sourceFileId, logicalPartId })
    .where(
      and(
        eq(librarySections.organizationId, organizationId),
        eq(librarySections.revisionId, revisionId),
        isNull(librarySections.sourceFileId),
        isNull(librarySections.logicalPartId),
      ),
    );
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
    resourceId: editionId,
    changes: { filesListed: { old: null, new: { revisionId, sourceFileId } } },
  });
  return {
    revisionId,
    parseStatus,
    listed: await readListedFiles(scope),
  };
};

type EditionFiles =
  | {
      type: "complete";
      /** The revision readers see, which a new one replaces. */
      activeRevisionId: SafeId<"libraryRevision"> | null;
      files: ListedRevisionFile[];
      /** The revision that files missing from the one above come back from. */
      restoredFromRevisionId: SafeId<"libraryRevision"> | null;
    }
  | { type: "incomplete" };

/**
 * Every file a new revision of the edition has to hold: those of the revision
 * readers see, or of the latest one while none can be read. `incomplete` says
 * that the list does not account for all of the stored text.
 */
export const readEditionFiles = async ({
  tx,
  organizationId,
  editionId,
  recordAuditEvent,
}: AuditedEditionScope): Promise<EditionFiles | null> => {
  const edition = await lockLibraryEdition(tx, { organizationId, editionId });
  if (!edition) {
    return null;
  }
  const { activeRevisionId } = edition;
  const first = await listFileOfFirstRevision({
    tx,
    organizationId,
    editionId,
    recordAuditEvent,
  });
  if (!first) {
    return {
      type: "complete",
      activeRevisionId,
      files: [],
      restoredFromRevisionId: null,
    };
  }
  const [latest] = await tx
    .select({ id: libraryRevisions.id })
    .from(libraryRevisions)
    .where(
      and(
        eq(libraryRevisions.editionId, editionId),
        eq(libraryRevisions.organizationId, organizationId),
      ),
    )
    .orderBy(desc(libraryRevisions.revisionNumber))
    .limit(1);
  const revisionId = activeRevisionId ?? latest?.id ?? first.revisionId;
  const scope = { tx, organizationId, editionId, revisionId };
  const listed = await readListedFiles(scope);
  if (first.listed.type === "overflow" || listed.type === "overflow") {
    return { type: "incomplete" };
  }
  const { rows } = listed;
  if (rows.length === 0 || (await hasSectionOutsideListedFiles(scope))) {
    return { type: "incomplete" };
  }
  // No operation takes a file out of a book, so a file that could be read in
  // the first revision still belongs to it. A revision added before the first
  // one listed its file may be without it.
  const missing =
    first.parseStatus === "ready"
      ? first.listed.rows.filter(
          ({ sha256Hex }) => !rows.some((row) => row.sha256Hex === sha256Hex),
        )
      : [];
  return {
    type: "complete",
    activeRevisionId,
    files: [...withFreePartIds(missing, rows), ...rows],
    restoredFromRevisionId: missing.length > 0 ? first.revisionId : null,
  };
};

/**
 * Gives a part whose id is taken the next free one: a form numbers its own
 * files from the first, whatever the book already holds.
 */
export const withFreePartIds = <Part extends { logicalPartId: string }>(
  parts: readonly Part[],
  taken: readonly { logicalPartId: string }[],
): Part[] => {
  const used = new Set(taken.map(({ logicalPartId }) => logicalPartId));
  return parts.map((part) => {
    let { logicalPartId } = part;
    for (let ordinal = 0; used.has(logicalPartId); ordinal += 1) {
      logicalPartId = logicalPartIdAt(ordinal);
    }
    used.add(logicalPartId);
    return { ...part, logicalPartId };
  });
};
