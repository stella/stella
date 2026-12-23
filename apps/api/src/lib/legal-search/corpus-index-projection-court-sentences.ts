import { panic } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { IMPORT_SOURCE_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";

import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { storedCourtSentences } from "@/api/lib/case-law/court-sentences";
import {
  COURT_SENTENCE_SOURCE_KEYS,
  courtSentenceRowsSql,
} from "@/api/lib/case-law/court-sentences-sql";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readAsIngestionRole } from "@/api/lib/db/ingestion-role";

type SentenceDecision = {
  id: SafeId<"caseLawDecision">;
  jurisdiction: string;
};

const SENTENCE_JURISDICTIONS: ReadonlySet<string> = new Set(
  COURT_SENTENCE_SOURCE_KEYS.map((key) => IMPORT_SOURCE_MANIFESTS[key].country),
);

const rowSchema = v.object({
  decisionId: v.string(),
  sentences: v.unknown(),
  keywords: v.unknown(),
});

/**
 * The one loader of the courts' own legal sentences a case-law projection
 * input carries, over the rows the public view serves, so a sentence is
 * found exactly while it is shown. Every path that derives a projection
 * calls it and derives the same sentences.
 *
 * A jurisdiction without such a source pays no query. The records admit only
 * the ingestion role, so a caller on another role takes it for this read:
 * without it the read would find none and derive another document.
 */
export const readCaseLawCourtSentences = async (
  tx: Transaction,
  decisions: readonly SentenceDecision[],
): Promise<ReadonlyMap<string, readonly string[]>> => {
  const byDecision = new Map(
    decisions.map(({ id }): [string, string[]] => [String(id), []]),
  );
  const ids = decisions
    .filter(({ jurisdiction }) => SENTENCE_JURISDICTIONS.has(jurisdiction))
    .map(({ id }) => id);
  if (ids.length === 0) {
    return byDecision;
  }
  const rows = v.parse(
    v.array(rowSchema),
    executedRows(
      await readAsIngestionRole(
        tx,
        async () =>
          await tx.execute(sql`
            SELECT record.host_decision_id::text AS "decisionId",
              record.sentences,
              record.keywords
            FROM (${courtSentenceRowsSql()}) AS record
            WHERE record.host_decision_id = ANY(string_to_array(${ids.join(",")}, ',')::uuid[])
            ORDER BY record.host_decision_id, record.source_id, record.source_document_id
          `),
      ),
    ),
  );
  for (const row of rows) {
    const texts =
      byDecision.get(row.decisionId) ??
      panic("A court sentence read returned an unrequested decision", {
        decisionId: row.decisionId,
      });
    for (const { text } of storedCourtSentences(row).sentences) {
      // The decision's entry and the collection often print one sentence.
      if (!texts.includes(text)) {
        texts.push(text);
      }
    }
  }
  return byDecision;
};
