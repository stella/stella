import { panic, Result, TaggedError } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";

import type { PublicCountrySurface } from "@stll/api-contract/public-country-capability";
import type { StoredRawResultReader } from "@stll/case-law-ingestion-core/ingestion-types";
import { mapWithConcurrency } from "@stll/concurrency";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import type { EmptyAst } from "@stll/legal-ast/document-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { legislationDocuments } from "@/api/db/schema";
import { corpusStorageMode } from "@/api/env-base";
import type { SafeId } from "@/api/lib/branded-types";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import { createCorpusAstCache } from "@/api/lib/legal-search/corpus-ast-cache";
import {
  readCorpusText,
  readSizedCorpusAst,
} from "@/api/lib/legal-search/corpus-reads";
import {
  parsePersistedCorpusAst,
  readCorpusForRecovery,
  readCorpusPayloadOrFallback,
} from "@/api/lib/legal-search/corpus-storage";
import {
  canonicalLegislationAstSource,
  canonicalLegislationTextSource,
} from "@/api/lib/legal-search/legislation-canonical-source";
import {
  derivedAiLegislationVersion,
  redistributableLegislationVersionFor,
} from "@/api/lib/legal-search/legislation-redistribution";
import {
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";
import { readStoredRawFromS3 } from "@/api/lib/legal-search/stored-raw";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";

/** What a stored consolidation must carry for its blocks to be readable. */
export type LegislationVersionAstRow = {
  id: SafeId<"legislationDocument">;
  astS3Key: string | null;
  documentAst: unknown;
};

/**
 * The columns `readVersionAst` reads, for a caller's own select. The `CASE`
 * is `canonicalLegislationAstSource` in SQL; the page-read test holds the two
 * to the same answer for every mode and key state.
 *
 * `document_ast` holds a whole consolidated statute, so it is projected only
 * for the rows that will be parsed out of it. For a row object storage serves,
 * the `CASE` never evaluates the column, so Postgres neither detoasts the
 * JSONB nor puts it on the wire.
 */
export const versionAstColumnsFor = (mode: CorpusStorageMode) => ({
  id: legislationDocuments.id,
  astS3Key: legislationDocuments.astS3Key,
  documentAst:
    mode === "off"
      ? sql<unknown>`${legislationDocuments.documentAst}`
      : sql<unknown>`CASE WHEN ${legislationDocuments.astS3Key} IS NULL THEN ${legislationDocuments.documentAst} END`,
});

/** {@link versionAstColumnsFor} the mode configured now. */
export const versionAstColumns = () =>
  versionAstColumnsFor(corpusStorageMode());

/**
 * The columns `readVersionText` reads, for a caller's own select. The same
 * rule as {@link versionAstColumnsFor}, as `canonicalLegislationTextSource`:
 * `fulltext` runs to megabytes for a large code, so only a row object storage
 * does not serve carries it.
 */
export const versionTextColumnsFor = (mode: CorpusStorageMode) => ({
  textS3Key: legislationDocuments.textS3Key,
  fulltext:
    mode === "off"
      ? sql<string | null>`${legislationDocuments.fulltext}`
      : sql<
          string | null
        >`CASE WHEN ${legislationDocuments.textS3Key} IS NULL THEN ${legislationDocuments.fulltext} END`,
});

/** {@link versionTextColumnsFor} the mode configured now. */
export const versionTextColumns = () =>
  versionTextColumnsFor(corpusStorageMode());

type StoredVersionReadOptions = {
  legislationDb: LegislationReadDb;
  id: SafeId<"legislationDocument">;
  purpose?: "reader" | "derived-ai";
  /** The surface this read serves; its country list decides publication. */
  surface: PublicCountrySurface;
};

/**
 * The gate a Postgres-copy read applies on its own. It runs in a second
 * transaction, after the object read has already failed, so it re-applies the
 * redistribution gate the first one passed rather than trusting it. A source
 * revoked between the two reads answers with no row, and the caller reports
 * the payload unavailable instead of serving text the publisher has withdrawn.
 */
const storedVersionGate = ({
  id,
  purpose = "reader",
  surface,
}: Pick<StoredVersionReadOptions, "id" | "purpose" | "surface">) =>
  and(
    eq(legislationDocuments.id, id),
    redistributableLegislationVersionFor(surface),
    purpose === "derived-ai" ? derivedAiLegislationVersion : undefined,
  );

/** The Postgres copy of one version's AST: one row, one column. */
export const readStoredVersionAst = async ({
  legislationDb,
  ...gate
}: StoredVersionReadOptions): Promise<unknown> => {
  const [row] = await legislationDb(
    async (tx) =>
      await tx
        .select({ documentAst: legislationDocuments.documentAst })
        .from(legislationDocuments)
        .where(storedVersionGate(gate))
        .limit(1),
  );
  return row?.documentAst ?? null;
};

/** The Postgres copy of one version's text: one row, one column. */
const readStoredVersionText = async ({
  legislationDb,
  ...gate
}: StoredVersionReadOptions): Promise<string | null> => {
  const [row] = await legislationDb(
    async (tx) =>
      await tx
        .select({ fulltext: legislationDocuments.fulltext })
        .from(legislationDocuments)
        .where(storedVersionGate(gate))
        .limit(1),
  );
  return row?.fulltext ?? null;
};

type ReadVersionTextOptions = {
  row: {
    id: SafeId<"legislationDocument">;
    textS3Key: string | null;
    fulltext: string | null;
  };
  legislationDb: LegislationReadDb;
  /** Names the reading endpoint in a payload-unavailable capture. */
  step: string;
  surface: PublicCountrySurface;
  /** The caller already selected the fallback in its visible version row. */
  readFallback?: () => string | null;
};

/**
 * One version's text, from object storage when the corpus keeps it there and
 * from the Postgres copy otherwise. Never call this inside a database
 * transaction.
 */
export const readVersionText = async ({
  row: { id, textS3Key, fulltext },
  legislationDb,
  step,
  surface,
  readFallback,
}: ReadVersionTextOptions): Promise<string | null> => {
  const source = canonicalLegislationTextSource(
    { textS3Key },
    corpusStorageMode(),
  );
  switch (source.type) {
    case "database":
      return fulltext;
    case "object_storage":
      return await readCorpusPayloadOrFallback({
        documentId: id,
        key: source.key,
        step,
        read: async () => await readCorpusText(source.key),
        fallback:
          readFallback ??
          (async () =>
            await readStoredVersionText({ legislationDb, id, surface })),
      });
    default: {
      source satisfies never;
      return panic("Unhandled legislation payload source");
    }
  }
};

// Corpus storage can be off. Compare only the reading, excluding the
// document envelope, and let jsonb ignore object key order.
export const matchesStoredReading = async ({
  scopedDb,
  id,
  fulltext,
  ast,
}: {
  scopedDb: ScopedDb;
  id: SafeId<"legislationDocument">;
  fulltext: string | null;
  ast: DocumentAst | EmptyAst | null;
}) =>
  await scopedDb(async (tx) => {
    const [match] = await tx
      .select({ id: legislationDocuments.id })
      .from(legislationDocuments)
      .where(
        and(
          eq(legislationDocuments.id, id),
          sql`${legislationDocuments.fulltext} IS NOT DISTINCT FROM ${fulltext}`,
          sql`${legislationDocuments.documentAst}->'blocks' IS NOT DISTINCT FROM ${ast?.blocks !== undefined ? JSON.stringify(ast.blocks) : null}::text::jsonb`,
          sql`${legislationDocuments.documentAst}->'furtherEditions' IS NOT DISTINCT FROM ${ast?.furtherEditions !== undefined ? JSON.stringify(ast.furtherEditions) : null}::text::jsonb`,
        ),
      );
    return match !== undefined;
  });

/** Only this source's content-addressed, complete originals can prove wording. */
export const readLegislationOriginal = async ({
  sourceId,
  key,
  read = readStoredRawFromS3,
}: {
  sourceId: SafeId<"legislationSource">;
  key: string;
  read?: StoredRawResultReader | undefined;
}) => {
  const owner = { family: RAW_SOURCE_FAMILY.LEGISLATION, sourceId } as const;
  const prefix = `${owner.family}/raw/${sourceId}/`;
  if (
    !key.startsWith(prefix) ||
    !/^[0-9a-f]{64}$/u.test(key.slice(prefix.length))
  ) {
    return { type: "unproven" } as const;
  }
  const original = await read(key);
  if (original.isErr()) {
    return { type: "read-failed", error: original.error } as const;
  }
  if (
    original.value === null ||
    rawSourcePayloadKey({ owner, data: original.value }) !== key
  ) {
    return { type: "unproven" } as const;
  }
  const bytes = original.value;
  const decoded = Result.try(() =>
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
  );
  return decoded.isOk()
    ? ({ type: "original", data: decoded.value } as const)
    : ({ type: "unproven" } as const);
};

/** Corpus index projection reads the selected legislation version. */
export const readLegislationProjectionText = async (key: string) =>
  await readCorpusText(key);

export const readLegislationProjectionAst = async (
  key: string,
  report: NonNullable<Parameters<typeof readSizedCorpusAst>[1]>["report"],
) => await readSizedCorpusAst(key, report === undefined ? {} : { report });

/**
 * Consolidations a read has parsed, shared across requests. See
 * `createCorpusAstCache` for why a cached payload cannot outlive its row.
 */
const versionAstCache = createCorpusAstCache({
  maxHeapBytes: LIMITS.legislationAstCacheMaxHeapBytes,
  read: async (storedKey, { report }) =>
    await readSizedCorpusAst(storedKey, report === undefined ? {} : { report }),
});

export type ReadVersionAstOptions = {
  row: LegislationVersionAstRow;
  legislationDb: LegislationReadDb;
  /** Names the reading endpoint in a payload-unavailable capture. */
  step: string;
  purpose?: "reader" | "derived-ai";
  surface: PublicCountrySurface;
};

/**
 * One version's parsed AST, from object storage when the corpus keeps it
 * there and from the Postgres copy otherwise. An object-storage value is
 * shared with other requests and frozen.
 *
 * Corpus payloads are whole zstd objects, so a block range cannot be read on
 * its own: a caller that needs one reads the version once and slices the
 * result. Never call this inside a database transaction, because object
 * storage is a network hop that must not hold one open.
 */
type ReadVersionAstPayloadOptions = Pick<
  ReadVersionAstOptions,
  "row" | "step"
> & {
  readStoredAst: () => Promise<unknown>;
};

const readVersionAstPayload = async ({
  row,
  readStoredAst,
  step,
}: ReadVersionAstPayloadOptions): Promise<DocumentAst | EmptyAst | null> => {
  const source = canonicalLegislationAstSource(row, corpusStorageMode());
  switch (source.type) {
    case "database":
      return parsePersistedCorpusAst(row.documentAst);
    case "object_storage":
      return await readCorpusPayloadOrFallback({
        documentId: row.id,
        key: source.key,
        step,
        read: async () =>
          await versionAstCache.read(source.key, {
            report: { documentId: row.id },
          }),
        fallback: async () => parsePersistedCorpusAst(await readStoredAst()),
      });
    default: {
      source satisfies never;
      return panic("Unhandled legislation payload source");
    }
  }
};

/**
 * Invalid stored structure is an error the caller handles, not a missing
 * value: the version's independent text may still be readable.
 */
const readRecoverableVersionAst = async (
  options: ReadVersionAstPayloadOptions,
) =>
  await readCorpusForRecovery({
    documentId: options.row.id,
    read: async () => await readVersionAstPayload(options),
  });

/**
 * What a read of one version's structure found. Only `blocks` can say that a
 * provision is not in the version.
 */
export type VersionStructure =
  | { type: "blocks"; blocks: readonly Block[] }
  /** The version is held without blocks, for example as plain text. */
  | { type: "no-blocks" }
  /** Structure is stored, but no reader of it can read it. */
  | { type: "unreadable" };

const versionStructure = (
  ast: Result<DocumentAst | EmptyAst | null, unknown>,
): VersionStructure => {
  if (ast.isErr()) {
    return { type: "unreadable" };
  }
  return ast.value !== null &&
    "blocks" in ast.value &&
    ast.value.blocks.length > 0
    ? { type: "blocks", blocks: ast.value.blocks }
    : { type: "no-blocks" };
};

export const readVersionAst = async (options: ReadVersionAstOptions) =>
  await readRecoverableVersionAst({
    row: options.row,
    step: options.step,
    readStoredAst: async () =>
      await readStoredVersionAst({
        legislationDb: options.legislationDb,
        id: options.row.id,
        ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
        surface: options.surface,
      }),
  });

/** One version's structure; see {@link readVersionAst}. */
export const readVersionBlocks = async (
  options: ReadVersionAstOptions,
): Promise<VersionStructure> => versionStructure(await readVersionAst(options));

// A comparison batch retains at most 512 MiB of decoded payloads; the AST
// cache's own heap budget cannot bound values retained by a caller.
const VERSION_CHANGE_BATCH_MAX_DECODED_BYTES = 512 * 1024 * 1024;
export const VERSION_CHANGE_COMPARISON_BATCH_MAX = 2;
const VERSION_CHANGE_PAYLOAD_BATCH_MAX =
  VERSION_CHANGE_COMPARISON_BATCH_MAX * 2;

class VersionChangePayloadTooLargeError extends TaggedError(
  "VersionChangePayloadTooLargeError",
)<{
  message: string;
  documentId: SafeId<"legislationDocument">;
}> {}
const VERSION_CHANGE_OBJECT_CONCURRENCY = 2;

export type VersionChangePayload = VersionStructure & {
  payloadRevision: bigint;
};

type ReadVersionChangePayloadsOptions = {
  db: ScopedDb;
  ids: readonly SafeId<"legislationDocument">[];
  mode?: CorpusStorageMode;
  readObjectAst?: typeof versionAstCache.read;
};

type VersionChangePayloadRead = Result<
  readonly [SafeId<"legislationDocument">, VersionChangePayload],
  VersionChangePayloadTooLargeError
>;

/**
 * A bounded comparison batch reads each canonical payload once. Object reads
 * run after the SQL transaction closes. An unavailable object rejects the batch,
 * leaving its summaries stale for retry instead of recording empty comparisons.
 */
export const readVersionChangePayloads = async ({
  db,
  ids,
  mode = corpusStorageMode(),
  readObjectAst = versionAstCache.read,
}: ReadVersionChangePayloadsOptions) => {
  if (
    VERSION_CHANGE_PAYLOAD_BATCH_MAX < 2 ||
    ids.length > VERSION_CHANGE_PAYLOAD_BATCH_MAX ||
    ids.length * LIMITS.corpusPayloadMaxDecompressedBytes >
      VERSION_CHANGE_BATCH_MAX_DECODED_BYTES
  ) {
    return panic("Version comparison payload batch exceeds its bound");
  }
  if (ids.length === 0) {
    return Result.ok(
      new Map<SafeId<"legislationDocument">, VersionChangePayload>(),
    );
  }
  const projection = versionAstColumnsFor(mode);
  const payloadBytes = sql`COALESCE(octet_length(${projection.documentAst}::text), 0)`;
  const rows = await db(
    async (tx) =>
      await tx
        .select({
          ...projection,
          documentAst: sql<unknown>`CASE WHEN ${payloadBytes} <= ${LIMITS.corpusPayloadMaxDecompressedBytes} THEN ${projection.documentAst} END`,
          oversized: sql<boolean>`${payloadBytes} > ${LIMITS.corpusPayloadMaxDecompressedBytes}`,
          payloadRevision: legislationDocuments.payloadRevision,
        })
        .from(legislationDocuments)
        .where(inArray(legislationDocuments.id, [...ids]))
        .limit(ids.length),
  );
  const payloads = await mapWithConcurrency({
    items: rows,
    limit: VERSION_CHANGE_OBJECT_CONCURRENCY,
    operation: async (row): Promise<VersionChangePayloadRead> => {
      if (row.oversized) {
        return Result.err(
          new VersionChangePayloadTooLargeError({
            message: "Version AST exceeds the corpus payload byte bound",
            documentId: row.id,
          }),
        );
      }
      const { payloadRevision } = row;
      const source = canonicalLegislationAstSource(row, mode);
      const ast = await (async () => {
        switch (source.type) {
          case "object_storage":
            return Result.ok(await readObjectAst(source.key));
          case "database":
            return Result.try(() => parsePersistedCorpusAst(row.documentAst));
          default:
            source satisfies never;
            return panic("Unhandled version comparison payload source");
        }
      })();
      return Result.ok([row.id, { ...versionStructure(ast), payloadRevision }]);
    },
  });
  return Result.all(payloads).map((entries) => new Map(entries));
};

type ReadVersionBlocksBatchOptions<T> = Omit<ReadVersionAstOptions, "row"> & {
  rows: readonly LegislationVersionAstRow[];
  select: (structure: VersionStructure, row: LegislationVersionAstRow) => T;
};

/** Share one gated fallback query across every failed object read in the set. */
export const readVersionBlocksBatch = async <T>({
  rows,
  legislationDb,
  step,
  purpose = "reader",
  surface,
  select,
}: ReadVersionBlocksBatchOptions<T>) => {
  let storedRows:
    Promise<Map<SafeId<"legislationDocument">, unknown>> | undefined;
  const readStoredRows = async () => {
    const records = await legislationDb(
      async (tx) =>
        await tx
          .select({
            id: legislationDocuments.id,
            documentAst: legislationDocuments.documentAst,
          })
          .from(legislationDocuments)
          .where(
            and(
              inArray(
                legislationDocuments.id,
                rows.map(({ id }) => id),
              ),
              redistributableLegislationVersionFor(surface),
              purpose === "derived-ai"
                ? derivedAiLegislationVersion
                : undefined,
            ),
          )
          .limit(rows.length),
    );
    return new Map(records.map(({ id, documentAst }) => [id, documentAst]));
  };
  return await mapWithConcurrency({
    items: rows,
    limit: 2,
    operation: async (row) => {
      const ast = await readRecoverableVersionAst({
        row,
        step,
        readStoredAst: async () => {
          storedRows ??= readStoredRows();
          return (await storedRows).get(row.id) ?? null;
        },
      });
      return {
        id: row.id,
        value: select(versionStructure(ast), row),
      };
    },
  });
};
