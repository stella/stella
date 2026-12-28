import { panic, Result } from "better-result";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";

import { mapWithConcurrency } from "@stll/concurrency";
import { isSurfaceForm } from "@stll/legal-morphology/dictionary";
import type { MorphologyLanguage } from "@stll/legal-morphology/stem";
import { normalizeUnicode } from "@stll/text-normalize";

import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisionIdentifiers,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { setSharedStatementTimeout } from "@/api/db/shared-pool-timeouts";
import type { SafeId } from "@/api/lib/branded-types";
import {
  decisionTextAvailabilitySelection,
  decisionTextShownSql,
} from "@/api/lib/case-law/decision-text-availability";
import { caseLawPayloadOwnerFromRow } from "@/api/lib/case-law/payload-read-admission";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { executedRows } from "@/api/lib/db/executed-rows";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import {
  caseLawSearchableText,
  sectionsToPlainText,
} from "@/api/lib/legal-search/case-law-searchable-text";
import { readCaseLawDecisionText } from "@/api/lib/search/preview";
import { passageEnd } from "@/api/lib/search/preview-passages";
import { isRecord } from "@/api/lib/type-guards";

/** Per-statement ceiling: the stall bound of a scan that may run for hours. */
const STATEMENT_TIMEOUT_MS = 60_000;
const TEXT_READ_CONCURRENCY = 16;
/** Characters of text one counting statement parses. */
const COUNT_BATCH_CHARACTERS = 4_000_000;
/**
 * A longer text is parsed in parts, so no part outgrows what a `tsvector`
 * holds and every word of the text is counted.
 */
const PART_CHARACTERS = 100_000;
const PARTS_PER_PIECE = COUNT_BATCH_CHARACTERS / PART_CHARACTERS;

type ReadTransaction = <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>;

type VocabularyPageOptions = {
  readTransaction: ReadTransaction;
  language: MorphologyLanguage;
  /** Exclusive lower bound, `null` at the start of the walk. */
  afterId: SafeId<"caseLawDecision"> | null;
  /** Decisions of any language one page walks. */
  pageSize: number;
  readText?: typeof readCaseLawDecisionText;
};

export type VocabularyPage = {
  /** The last decision walked, or `null` past the last one. */
  lastId: SafeId<"caseLawDecision"> | null;
  /** Decisions of the language whose words were counted. */
  counted: number;
  /**
   * Decisions of the language whose text was not read, or that changed or
   * were taken down while it was: none of their words is counted.
   */
  unread: number;
  /** Those of them whose stored text the storage mode keeps out of reach. */
  storageOff: number;
  /** Decisions of the language that hold no text at all. */
  withoutText: number;
  /** How many of the counted decisions hold each word. */
  tokens: Map<string, number>;
};

/** Decisions whose text a reader is shown and may be passed on. */
const shownText = (ids: readonly SafeId<"caseLawDecision">[]) =>
  and(
    inArray(publishedCaseLawDecisions.id, [...ids]),
    redistributableCaseLawSource,
    decisionTextShownSql(publishedCaseLawDecisions),
  );

const payloadGeneration = () =>
  timestampCasToken(publishedCaseLawDecisions.updatedAt);

/**
 * One page of the decisions, in id order. The page is bounded before the
 * language is applied: a rare language's page is short instead of a walk
 * through every other decision.
 */
const readPageRows = async ({
  afterId,
  language,
  pageSize,
  readTransaction,
}: Omit<VocabularyPageOptions, "readText">) =>
  await readTransaction(async (tx) => {
    await setSharedStatementTimeout(tx, STATEMENT_TIMEOUT_MS);
    const walked = await tx
      .select({
        id: publishedCaseLawDecisions.id,
        language: publishedCaseLawDecisions.language,
      })
      .from(publishedCaseLawDecisions)
      .where(
        afterId === null
          ? undefined
          : gt(publishedCaseLawDecisions.id, afterId),
      )
      .orderBy(asc(publishedCaseLawDecisions.id))
      .limit(pageSize);
    const ids = walked
      .filter((row) => row.language === language)
      .map(({ id }) => id);
    const rows =
      ids.length === 0
        ? []
        : await tx
            .select({
              id: publishedCaseLawDecisions.id,
              caseNumber: publishedCaseLawDecisions.caseNumber,
              court: publishedCaseLawDecisions.court,
              ecli: publishedCaseLawDecisions.ecli,
              identifiers: sql<string[]>`ARRAY(
                SELECT identifier.value
                FROM ${caseLawDecisionIdentifiers} identifier
                WHERE identifier.decision_id = ${publishedCaseLawDecisions.id}
                ORDER BY identifier.type, identifier.value
              )`,
              fulltext: publishedCaseLawDecisions.fulltext,
              sections: publishedCaseLawDecisions.sections,
              textS3Key: publishedCaseLawDecisions.textS3Key,
              contentHash: publishedCaseLawDecisions.contentHash,
              generation: payloadGeneration(),
              ...decisionTextAvailabilitySelection(publishedCaseLawDecisions),
            })
            .from(publishedCaseLawDecisions)
            .innerJoin(
              caseLawSources,
              eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
            )
            .where(shownText(ids));
    return { lastId: walked.at(-1)?.id ?? null, rows };
  });

type VocabularyRow = Awaited<ReturnType<typeof readPageRows>>["rows"][number];

/**
 * The generation of each decision that is still shown. The page's rows were
 * read before its texts, and a decision may be changed or taken down in
 * between; its words are then not counted.
 */
const readCurrentGenerations = async (
  readTransaction: ReadTransaction,
  ids: readonly SafeId<"caseLawDecision">[],
): Promise<ReadonlyMap<string, string>> => {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = await readTransaction(async (tx) => {
    await setSharedStatementTimeout(tx, STATEMENT_TIMEOUT_MS);
    return await tx
      .select({
        id: publishedCaseLawDecisions.id,
        generation: payloadGeneration(),
      })
      .from(publishedCaseLawDecisions)
      .innerJoin(
        caseLawSources,
        eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
      )
      .where(shownText(ids));
  });
  return new Map(rows.map(({ id, generation }) => [id, generation]));
};

type TextPart = { document: number; content: string };

type TextBatch =
  /** Whole documents, each word counted once per document. */
  | { type: "documents"; parts: TextPart[] }
  /** A piece of one document too long for one statement. */
  | { type: "piece"; document: number; parts: TextPart[] };

const partsOf = (document: number, raw: string): TextPart[] => {
  // Postgres text holds no NUL, which a stored object may carry.
  const text = raw.replaceAll("\u0000", " ").toWellFormed();
  const parts: TextPart[] = [];
  let start = 0;
  while (start < text.length) {
    const end = passageEnd(text, start + PART_CHARACTERS);
    parts.push({ document, content: text.slice(start, end) });
    start = end;
  }
  return parts;
};

/** The texts cut into parts, in batches one counting statement each. */
const countBatches = (texts: readonly string[]): TextBatch[] => {
  const batches: TextBatch[] = [];
  let whole: TextPart[] = [];
  let characters = 0;
  for (const [document, text] of texts.entries()) {
    const parts = partsOf(document, text);
    if (text.length > COUNT_BATCH_CHARACTERS) {
      for (let at = 0; at < parts.length; at += PARTS_PER_PIECE) {
        batches.push({
          type: "piece",
          document,
          parts: parts.slice(at, at + PARTS_PER_PIECE),
        });
      }
      continue;
    }
    if (characters + text.length > COUNT_BATCH_CHARACTERS) {
      batches.push({ type: "documents", parts: whole });
      whole = [];
      characters = 0;
    }
    for (const part of parts) {
      whole.push(part);
    }
    characters += text.length;
  }
  if (whole.length > 0) {
    batches.push({ type: "documents", parts: whole });
  }
  return batches;
};

/**
 * How many of the texts hold each word, words as `to_tsvector('simple')`
 * finds them: spelled as the corpus wrote them, neither stemmed nor
 * unaccented, which is what the stemmer's suffix tables are written for.
 *
 * `normalize(..., NFC)` comes first: extracted PDF text is often decomposed,
 * and its combining marks would fail the word shape, losing the inflections
 * of every accented word that arrived in NFD.
 */
const countBatchWords = async (
  readTransaction: ReadTransaction,
  parts: readonly TextPart[],
): Promise<Map<string, number>> => {
  const rows = await readTransaction(async (tx) => {
    await setSharedStatementTimeout(tx, STATEMENT_TIMEOUT_MS);
    return executedRows(
      await tx.execute(sql`
        SELECT word.lexeme AS word, count(DISTINCT part.document)::int AS documents
        FROM jsonb_to_recordset(${JSON.stringify(parts)}::text::jsonb)
          AS part(document integer, content text)
        CROSS JOIN LATERAL unnest(
          to_tsvector('simple', normalize(part.content, NFC))
        ) AS word
        GROUP BY word.lexeme
      `),
    ).filter(isRecord);
  });
  const words = new Map<string, number>();
  for (const row of rows) {
    const word = row["word"];
    const documents = row["documents"];
    if (typeof word !== "string" || typeof documents !== "number") {
      return panic("The word count returned a row without a word or a count");
    }
    // Shape-filtered here, not after the scan: an OCR-heavy corpus holds
    // enough one-off garbage to grow the caller's map without bound.
    const canonical = normalizeUnicode(word, "NFC");
    if (isSurfaceForm(canonical)) {
      words.set(canonical, (words.get(canonical) ?? 0) + documents);
    }
  }
  return words;
};

const countWords = async (
  readTransaction: ReadTransaction,
  texts: readonly string[],
): Promise<Map<string, number>> => {
  const tokens = new Map<string, number>();
  /** The words of each document counted in pieces, so each counts once. */
  const inPieces = new Map<number, Set<string>>();
  for (const batch of countBatches(texts)) {
    // db-await-in-loop: one statement per batch of text, in turn, so the scan
    // takes one connection and one core of a live instance
    const words = await countBatchWords(readTransaction, batch.parts);
    const held =
      batch.type === "piece"
        ? (inPieces.get(batch.document) ?? new Set<string>())
        : null;
    for (const [word, documents] of words) {
      if (held === null) {
        tokens.set(word, (tokens.get(word) ?? 0) + documents);
      } else {
        held.add(word);
      }
    }
    if (batch.type === "piece" && held !== null) {
      inPieces.set(batch.document, held);
    }
  }
  for (const held of inPieces.values()) {
    for (const word of held) {
      tokens.set(word, (tokens.get(word) ?? 0) + 1);
    }
  }
  return tokens;
};

type RowText =
  | { type: "read"; text: string }
  | { type: "without_text" }
  | { type: "unread"; storageOff: boolean };

/**
 * A row's text for counting: only one that was read. The row's older copy of
 * a stored text is not one, nor are the sections of a row whose text the
 * store refuses.
 */
const readRowText = async (
  row: VocabularyRow,
  readText: typeof readCaseLawDecisionText,
): Promise<RowText> => {
  const text = await readText({
    owner: caseLawPayloadOwnerFromRow({
      decisionId: row.id,
      generation: row.generation,
      redactedAt: row.redactedAt,
      textWithdrawnAt: row.textWithdrawnAt,
    }),
    fulltext: row.fulltext,
    textS3Key: row.textS3Key,
    contentHash: row.contentHash,
  });
  if (Result.isError(text)) {
    return { type: "unread", storageOff: false };
  }
  switch (text.value.type) {
    case "read":
      return { type: "read", text: text.value.text };
    case "absent": {
      const sections = sectionsToPlainText(row.sections);
      return sections.length === 0
        ? { type: "without_text" }
        : { type: "read", text: sections };
    }
    case "unread":
      return {
        type: "unread",
        storageOff: text.value.reason === "storage_off",
      };
    case "withheld":
      return { type: "unread", storageOff: false };
    default:
      text.value satisfies never;
      return panic("Unhandled decision text outcome");
  }
};

/**
 * The words of one page of a language's shown decisions, read from their
 * canonical text wherever corpus storage keeps it, so no search provider's
 * projection has to exist. The text is the one a decision is searched by.
 */
export const readVocabularyPage = async ({
  readText = readCaseLawDecisionText,
  readTransaction,
  ...page
}: VocabularyPageOptions): Promise<VocabularyPage> => {
  const { lastId, rows } = await readPageRows({ readTransaction, ...page });
  const reads = await mapWithConcurrency({
    items: rows,
    limit: TEXT_READ_CONCURRENCY,
    operation: async (row) => ({ row, text: await readRowText(row, readText) }),
  });
  const current = await readCurrentGenerations(
    readTransaction,
    rows.map(({ id }) => id),
  );
  const texts: string[] = [];
  let unread = 0;
  let storageOff = 0;
  let withoutText = 0;
  for (const { row, text } of reads) {
    if (current.get(row.id) !== row.generation) {
      unread += 1;
      continue;
    }
    switch (text.type) {
      case "read":
        texts.push(caseLawSearchableText({ ...row, text: text.text }));
        break;
      case "without_text":
        withoutText += 1;
        break;
      case "unread":
        unread += 1;
        storageOff += text.storageOff ? 1 : 0;
        break;
      default:
        text satisfies never;
        return panic("Unhandled row text outcome");
    }
  }
  return {
    lastId,
    counted: texts.length,
    unread,
    storageOff,
    withoutText,
    tokens: await countWords(readTransaction, texts),
  };
};
