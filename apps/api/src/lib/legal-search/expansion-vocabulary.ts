import { Result } from "better-result";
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
  /** Decisions of the language whose stored text could not be read. */
  unread: number;
  /** How many of the counted decisions hold each word. */
  tokens: Map<string, number>;
};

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
              generation: timestampCasToken(
                publishedCaseLawDecisions.updatedAt,
              ),
              ...decisionTextAvailabilitySelection(publishedCaseLawDecisions),
            })
            .from(publishedCaseLawDecisions)
            .innerJoin(
              caseLawSources,
              eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
            )
            .where(
              and(
                inArray(publishedCaseLawDecisions.id, ids),
                redistributableCaseLawSource,
                decisionTextShownSql(publishedCaseLawDecisions),
              ),
            );
    return { lastId: walked.at(-1)?.id ?? null, rows };
  });

type TextPart = { document: number; content: string };

/** The texts cut into parts, in batches one counting statement each. */
const countBatches = (texts: readonly string[]): TextPart[][] => {
  const batches: TextPart[][] = [];
  let batch: TextPart[] = [];
  let characters = 0;
  for (const [document, raw] of texts.entries()) {
    // Whole documents only: a word is counted once per document and batch.
    if (batch.length > 0 && characters + raw.length > COUNT_BATCH_CHARACTERS) {
      batches.push(batch);
      batch = [];
      characters = 0;
    }
    // Postgres text holds no NUL, which a stored object may carry.
    const text = raw.replaceAll("\u0000", " ").toWellFormed();
    let start = 0;
    while (start < text.length) {
      const end = passageEnd(text, start + PART_CHARACTERS);
      batch.push({ document, content: text.slice(start, end) });
      start = end;
    }
    characters += raw.length;
  }
  if (batch.length > 0) {
    batches.push(batch);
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
const countWords = async (
  readTransaction: ReadTransaction,
  texts: readonly string[],
): Promise<Map<string, number>> => {
  const tokens = new Map<string, number>();
  for (const parts of countBatches(texts)) {
    // db-await-in-loop: one statement per batch of text, in turn, so the scan
    // takes one connection and one core of a live instance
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
    for (const row of rows) {
      const word = row["word"];
      const documents = Number(row["documents"]);
      if (typeof word !== "string" || !Number.isFinite(documents)) {
        continue;
      }
      // Shape-filtered here, not after the scan: an OCR-heavy corpus holds
      // enough one-off garbage to grow the caller's map without bound.
      const canonical = normalizeUnicode(word, "NFC");
      if (isSurfaceForm(canonical)) {
        tokens.set(canonical, (tokens.get(canonical) ?? 0) + documents);
      }
    }
  }
  return tokens;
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
    operation: async (row) => {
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
      return Result.isError(text)
        ? null
        : caseLawSearchableText({
            ...row,
            text: text.value ?? sectionsToPlainText(row.sections),
          });
    },
  });
  const texts = reads.filter((text) => text !== null);
  return {
    lastId,
    counted: texts.length,
    unread: reads.length - texts.length,
    tokens: await countWords(readTransaction, texts),
  };
};
