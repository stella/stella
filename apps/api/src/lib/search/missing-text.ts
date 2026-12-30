import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readDocumentUnderstandingRecords } from "@/api/lib/document-understanding/read-record";
import {
  unreadPagesOf,
  type UnreadPagesRow,
} from "@/api/lib/search/unread-pages";

type MissingTextPages = {
  /** Pages no recognition has read. */
  unread: readonly number[];
  /** Pages recognition read and found no text on. */
  withoutResult: readonly number[];
};

type LoadMissingTextPagesOptions = {
  entityVersionId: SafeId<"entityVersion">;
  extracted: UnreadPagesRow & {
    ocrRunId: SafeId<"documentProcessingRun"> | null;
    sourceFieldId: SafeId<"field"> | null;
    sourceFileId: string | null;
    sourceSha256Hex: string | null;
  };
  tx: Pick<Transaction, "select">;
  workspaceId: SafeId<"workspace">;
};

/** The pages of a file a reader of its stored text gets nothing for. */
export const loadMissingTextPages = async ({
  entityVersionId,
  extracted,
  tx,
  workspaceId,
}: LoadMissingTextPagesOptions): Promise<MissingTextPages> => {
  const unread = unreadPagesOf(extracted);
  if (extracted.ocrRunId === null) {
    return { unread, withoutResult: [] };
  }
  const records = await readDocumentUnderstandingRecords({
    entityVersionId,
    tx,
    workspaceId,
  });
  const structure = records.find(
    (record) =>
      record.fieldId === extracted.sourceFieldId &&
      record.sourceFileId === extracted.sourceFileId &&
      record.sourceSha256Hex === extracted.sourceSha256Hex,
  )?.structure;
  if (
    structure === undefined ||
    structure.state === "missing" ||
    structure.source !== "ocr"
  ) {
    return { unread, withoutResult: [] };
  }
  return {
    unread,
    withoutResult: structure.content.units.flatMap((unit) =>
      unit.kind === "page" && unit.readability === "unreadable"
        ? [unit.number]
        : [],
    ),
  };
};

/**
 * The unread pages of the files behind search hits, by document. The pages
 * without a result stay with the tools that read one document: naming them
 * takes the decrypted structure of every hit.
 */
export const loadUnreadPages = async (
  tx: Pick<Transaction, "query">,
  {
    entityIds,
    organizationId,
    workspaceIds,
  }: {
    entityIds: SafeId<"entity">[];
    organizationId: SafeId<"organization">;
    workspaceIds: SafeId<"workspace">[];
  },
): Promise<ReadonlyMap<string, readonly number[]>> => {
  if (entityIds.length === 0) {
    return new Map();
  }
  const rows = await tx.query.extractedContent.findMany({
    where: {
      entityId: { in: entityIds },
      organizationId: { eq: organizationId },
      workspaceId: { in: workspaceIds },
    },
    columns: {
      entityId: true,
      extractedAt: true,
      unreadPages: true,
      unreadPagesExtractedAt: true,
      unreadPagesReaderVersion: true,
      sourceEntityVersionId: true,
    },
    with: { entity: { columns: { currentVersionId: true } } },
    limit: entityIds.length,
  });
  return new Map(
    rows.flatMap((row) =>
      // The text of a version before says nothing about the current file.
      row.sourceEntityVersionId !== null &&
      row.entity?.currentVersionId === row.sourceEntityVersionId
        ? [[row.entityId, unreadPagesOf(row)] as const]
        : [],
    ),
  );
};

/** `2, 5-9`: a scanned file can lack hundreds of pages in a row. */
export const formatPages = (pages: readonly number[]): string => {
  const ranges: { first: number; last: number }[] = [];
  for (const page of pages) {
    const range = ranges.at(-1);
    if (range?.last === page - 1) {
      range.last = page;
    } else {
      ranges.push({ first: page, last: page });
    }
  }
  return ranges
    .map(({ first, last }) =>
      first === last ? `${first}` : `${first}-${last}`,
    )
    .join(", ");
};

/** One sentence per kind of missing page, or null when the text is whole. */
export const describeMissingText = ({
  unread,
  withoutResult,
}: MissingTextPages): string | null => {
  const sentences: string[] = [];
  if (unread.length > 0) {
    sentences.push(
      `The text of these pages is missing, they are not recognized yet: ${formatPages(unread)}. Call read_document and follow its contentState.`,
    );
  }
  if (withoutResult.length > 0) {
    sentences.push(
      `No text was recognized on these pages: ${formatPages(withoutResult)}. Open the file to see them.`,
    );
  }
  return sentences.length === 0 ? null : sentences.join(" ");
};
