import { panic } from "better-result";
import { and, asc, eq, gt, inArray, ne, sql } from "drizzle-orm";

import { pushEach } from "@stll/collections";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions,
  caseLawIsirAttachmentRaw,
  caseLawSavedStates,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { liveCaseLawLegacyReferenceSql } from "@/api/lib/legal-search/case-law-legacy-reference-sql";
import { CASE_LAW_DOCUMENT_ROWS } from "@/api/lib/legal-search/case-law-raw-key-columns";
import { liveLegacyReferenceQuery } from "@/api/lib/legal-search/case-law-raw-sweeps";
import { legacyCaseLawRawPrefix } from "@/api/lib/legal-search/raw-source-storage";

/**
 * The stored rows, of whatever source, that name an object of one source's
 * older raw layout. The columns asked are the ones
 * `CASE_LAW_RAW_KEY_COLUMNS` lists as asked.
 */

/** What kind of stored row still names an object of the older layout. */
export const LEGACY_REFERENCE_HOLDER = {
  DECISION: "decision",
  /** Its text is withdrawn, and the layout pass does not move it. */
  WITHDRAWN_DECISION: "withdrawn-decision",
  /** A decision whose stored parse was made from the object. */
  PARSED_DECISION: "parsed-decision",
  /** A publisher identity, named by its publisher document id. */
  IDENTITY: "identity",
  /** A supplement, named by its publisher document id. */
  SUPPLEMENT: "supplement",
  /** An attachment to a held decision, named by its publisher document id. */
  ATTACHMENT: "attachment",
  /** An insolvency register attachment recorded for deletion. */
  ISIR_ATTACHMENT: "isir-attachment",
  /** A decision whose former row a replacing load saved outside the database. */
  SAVED_STATE: "saved-state",
} as const;

export type LegacyReference = {
  holder: (typeof LEGACY_REFERENCE_HOLDER)[keyof typeof LEGACY_REFERENCE_HOLDER];
  id: string;
  key: string;
};

/**
 * Rows one read takes. Every read is a transaction of its own over the next
 * stretch of an index, so none grows with its table.
 */
export const REFERENCE_PAGE_ROWS = 5000;

type PageOptions<Row> = {
  /** The last row of the page before; null for the first page. */
  after: Row | null;
  limit: number;
};

type PagedRowsOptions<Row> = {
  readPage: (options: PageOptions<Row>) => Promise<Row[]>;
  /** Whether to read on after this page. */
  visit: (rows: Row[]) => Promise<boolean> | boolean;
};

/** Every row of a keyset walk, page by page, until `visit` has enough. */
export const visitPagedRows = async <Row>({
  readPage,
  visit,
}: PagedRowsOptions<Row>): Promise<void> => {
  const walk = async (after: Row | null): Promise<void> => {
    const rows = await readPage({ after, limit: REFERENCE_PAGE_ROWS });
    const last = rows.at(-1);
    if (
      (await visit(rows)) &&
      rows.length === REFERENCE_PAGE_ROWS &&
      last !== undefined
    ) {
      await walk(last);
    }
  };
  await walk(null);
};

type OtherSourceReferenceRow = {
  id: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
  key: string | null;
  textWithdrawnAt: Date | null;
};

/**
 * The live decisions, of every source but one, that point outside their own
 * prefix. Spelled as the partial index has it, whose rows are all it reads.
 */
export const otherSourceLegacyReferenceQuery = (
  tx: Transaction,
  {
    sourceId,
    after,
    limit,
  }: PageOptions<Pick<OtherSourceReferenceRow, "id" | "sourceId">> & {
    sourceId: SafeId<"caseLawSource">;
  },
) =>
  tx
    .select({
      id: caseLawDecisions.id,
      sourceId: caseLawDecisions.sourceId,
      key: caseLawDecisions.sourceRawS3Key,
      textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
    })
    .from(caseLawDecisions)
    .where(
      and(
        ne(caseLawDecisions.sourceId, sourceId),
        after === null
          ? undefined
          : sql`(${caseLawDecisions.sourceId}, ${caseLawDecisions.id}) > (${after.sourceId}::uuid, ${after.id}::uuid)`,
        liveCaseLawLegacyReferenceSql({
          decisionId: caseLawDecisions.id,
          redactedAt: caseLawDecisions.redactedAt,
          sourceId: caseLawDecisions.sourceId,
          sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
        }),
      ),
    )
    .orderBy(asc(caseLawDecisions.sourceId), asc(caseLawDecisions.id))
    .limit(limit);

type ParsedElsewhereRow = {
  id: SafeId<"caseLawDecision">;
  key: string | null;
  redactedAt: Date | null;
};

/**
 * The decisions whose stored parse was not made from the payload they point
 * at: one that was names it twice, and its pointer is asked already. Spelled
 * as `case_law_decisions_parse_pending_idx` has it.
 */
export const parsedElsewhereQuery = (
  tx: Transaction,
  { after, limit }: PageOptions<Pick<ParsedElsewhereRow, "id">>,
) =>
  tx
    .select({
      id: caseLawDecisions.id,
      key: caseLawDecisions.parsedSourceRawS3Key,
      redactedAt: caseLawDecisions.redactedAt,
    })
    .from(caseLawDecisions)
    .where(
      and(
        after === null ? undefined : gt(caseLawDecisions.id, after.id),
        sql`${caseLawDecisions.parsedSourceRawS3Key} IS DISTINCT FROM ${caseLawDecisions.sourceRawS3Key}`,
      ),
    )
    .orderBy(asc(caseLawDecisions.id))
    .limit(limit);

type DocumentRows = (typeof CASE_LAW_DOCUMENT_ROWS)[number];

export type DocumentRow = {
  sourceId: SafeId<"caseLawSource">;
  sourceDocumentId: string;
  payloadKey: string | null;
  contentType: string | null;
  bodyKey: string | null;
};

/** One page of a table of publisher documents, over all sources. */
export const documentRowPageQuery = (
  tx: Transaction,
  { table, payload, body }: DocumentRows,
  { after, limit }: PageOptions<DocumentRow>,
) =>
  tx
    .select({
      sourceId: table.sourceId,
      sourceDocumentId: table.sourceDocumentId,
      payloadKey: payload,
      contentType: table.sourceRawContentType,
      bodyKey: sql<string | null>`${body}`,
    })
    .from(table)
    .where(
      after === null
        ? undefined
        : sql`(${table.sourceId}, ${table.sourceDocumentId}) > (${after.sourceId}::uuid, ${after.sourceDocumentId})`,
    )
    .orderBy(asc(table.sourceId), asc(table.sourceDocumentId))
    .limit(limit);

export const isirAttachmentKeyPageQuery = (
  tx: Transaction,
  { after, limit }: PageOptions<{ key: string }>,
) =>
  tx
    .select({
      id: caseLawIsirAttachmentRaw.sourceDocumentId,
      key: caseLawIsirAttachmentRaw.rawKey,
    })
    .from(caseLawIsirAttachmentRaw)
    .where(
      after === null
        ? undefined
        : gt(caseLawIsirAttachmentRaw.rawKey, after.key),
    )
    .orderBy(asc(caseLawIsirAttachmentRaw.rawKey))
    .limit(limit);

type SavedStateRow = { decisionId: SafeId<"caseLawDecision">; key: string };

export const savedStatePageQuery = (
  tx: Transaction,
  { after, limit }: PageOptions<SavedStateRow>,
) =>
  tx
    .select({
      decisionId: caseLawSavedStates.decisionId,
      key: caseLawSavedStates.saveKey,
    })
    .from(caseLawSavedStates)
    .where(
      after === null
        ? undefined
        : sql`(${caseLawSavedStates.decisionId}, ${caseLawSavedStates.saveKey}) > (${after.decisionId}::uuid, ${after.key})`,
    )
    .orderBy(
      asc(caseLawSavedStates.decisionId),
      asc(caseLawSavedStates.saveKey),
    )
    .limit(limit);

type ListLegacyReferencesOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  /** Rows of each kind to name at most. */
  limit: number;
};

/**
 * The stored rows that name an object of a source's older layout, up to
 * `limit` from each place one can be named. A saved state is an object itself
 * and is not read: one of a decision of the source may hold any of its keys.
 */
export const listLegacyReferences = async ({
  scopedDb,
  sourceId,
  limit,
}: ListLegacyReferencesOptions): Promise<LegacyReference[]> => {
  const prefix = legacyCaseLawRawPrefix(sourceId);
  const isSourceWide = (key: string | null): key is string =>
    key !== null &&
    key.startsWith(prefix) &&
    !key.startsWith(`${prefix}documents/`);
  const decisionHolder = ({
    textWithdrawnAt,
  }: Pick<OtherSourceReferenceRow, "textWithdrawnAt">) =>
    textWithdrawnAt === null
      ? LEGACY_REFERENCE_HOLDER.DECISION
      : LEGACY_REFERENCE_HOLDER.WITHDRAWN_DECISION;

  const ownDecisions = await scopedDb(
    async (tx) => await liveLegacyReferenceQuery(tx, { sourceId, limit }),
  );
  const references: LegacyReference[] = ownDecisions.map((row) => ({
    holder: decisionHolder(row),
    id: row.id,
    key: row.key ?? panic("A legacy reference names no key"),
  }));
  const collect = async <Row>(
    readPage: (tx: Transaction, options: PageOptions<Row>) => Promise<Row[]>,
    referencesOf: (
      rows: Row[],
    ) => Promise<LegacyReference[]> | LegacyReference[],
  ): Promise<void> => {
    const found: LegacyReference[] = [];
    await visitPagedRows<Row>({
      readPage: async (options) =>
        await scopedDb(async (tx) => await readPage(tx, options)),
      visit: async (rows) => {
        pushEach(found, await referencesOf(rows));
        return found.length < limit;
      },
    });
    pushEach(references, found.slice(0, limit));
  };

  await collect<OtherSourceReferenceRow>(
    async (tx, options) =>
      await otherSourceLegacyReferenceQuery(tx, { sourceId, ...options }),
    (rows) =>
      rows.flatMap((row) =>
        // Any key under the source is another decision's, so none is moved
        // or checked with the row that names it.
        row.key?.startsWith(prefix) === true
          ? [{ holder: decisionHolder(row), id: row.id, key: row.key }]
          : [],
      ),
  );
  await collect<ParsedElsewhereRow>(
    async (tx, options) => await parsedElsewhereQuery(tx, options),
    (rows) =>
      rows.flatMap(({ id, key, redactedAt }) =>
        redactedAt === null && isSourceWide(key)
          ? [{ holder: LEGACY_REFERENCE_HOLDER.PARSED_DECISION, id, key }]
          : [],
      ),
  );
  for (const documentRows of CASE_LAW_DOCUMENT_ROWS) {
    await collect<DocumentRow>(
      async (tx, options) =>
        await documentRowPageQuery(tx, documentRows, options),
      (rows) =>
        rows.flatMap(({ sourceDocumentId, payloadKey, bodyKey }) =>
          [payloadKey, bodyKey].filter(isSourceWide).map((key) => ({
            holder: documentRows.holder,
            id: sourceDocumentId,
            key,
          })),
        ),
    );
  }
  await collect<{ id: string; key: string }>(
    async (tx, options) => await isirAttachmentKeyPageQuery(tx, options),
    (rows) =>
      rows
        .filter(({ key }) => isSourceWide(key))
        .map((row) => ({
          holder: LEGACY_REFERENCE_HOLDER.ISIR_ATTACHMENT,
          ...row,
        })),
  );
  await collect<SavedStateRow>(
    async (tx, options) => await savedStatePageQuery(tx, options),
    async (rows) => {
      if (rows.length === 0) {
        return [];
      }
      const ofSource = await scopedDb(
        async (tx) =>
          await tx
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(
              and(
                inArray(caseLawDecisions.id, [
                  ...new Set(rows.map(({ decisionId }) => decisionId)),
                ]),
                eq(caseLawDecisions.sourceId, sourceId),
              ),
            ),
      );
      const ids = new Set(ofSource.map(({ id }) => id));
      return rows
        .filter(({ decisionId }) => ids.has(decisionId))
        .map(({ decisionId, key }) => ({
          holder: LEGACY_REFERENCE_HOLDER.SAVED_STATE,
          id: decisionId,
          key,
        }));
    },
  );
  return references;
};
