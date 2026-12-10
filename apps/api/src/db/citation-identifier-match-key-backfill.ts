/**
 * Citations stored before `identifier_match_key` existed get their key here,
 * the online repair behind migration
 * 20261126120000_case_law_citation_match_key.
 *
 * The key is written from the same fold the trigger applies
 * (`citationIdentifierMatchKeySql`), and the write names the column, so the
 * trigger computes it again from the row the update actually sees: a key
 * written here can never disagree with the row's own values, even when a
 * writer changes them meanwhile.
 *
 * Only a pending row is written and only its key, guarded by the pending
 * predicate: a committed batch is never written again, a re-run changes
 * nothing, and no other column of a citation is touched. The pass walks the
 * pending rows' partial index in id order, one window at a time
 * (`PendingRowPick`), and empties it. Until it is empty, a reopen also
 * matches the rows still in it by their folded columns
 * (`citation-arrivals.ts`), so nothing waits on this pass for its answer.
 */
import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import {
  CITATION_IDENTIFIER_MATCH_KEY_MIGRATION,
  citationIdentifierMatchKeyPendingSql,
  citationIdentifierMatchKeySql,
} from "@/api/lib/case-law/citation-identifier-match-key";

import {
  createPendingRowBackfill,
  type PendingRowBackfillOptions,
  type PendingRowWalkTarget,
} from "./pending-row-backfill";

/** Citations per batch; the runtime may shrink it under load. */
const BATCH = 2000;

const dialect = new PgDialect();

/** A fragment with no bound value, as the migrate connection's text. */
const render = (fragment: SQL): string => {
  const { sql: text, params } = dialect.sqlToQuery(fragment);
  return params.length === 0
    ? text
    : panic("A citation match-key fragment unexpectedly binds a value");
};

const COLUMNS = {
  identifierMatchKey: sql.raw('"identifier_match_key"'),
  normalizedIdentifierValue: sql.raw('"normalized_identifier_value"'),
  citationKey: sql.raw('"citation_key"'),
};

const CITATION_MATCH_KEY_PENDING = render(
  citationIdentifierMatchKeyPendingSql(COLUMNS),
);

const STORED_KEY = render(citationIdentifierMatchKeySql(COLUMNS));

/**
 * What the repair walks and writes: the pending rows' own partial index,
 * and the stored key, which the trigger computes again.
 */
export const CITATION_MATCH_KEY_WALK = {
  relation: "public.case_law_citations",
  pending: CITATION_MATCH_KEY_PENDING,
  pick: {
    kind: "pendingIndex",
    pageIndex: "case_law_citations_identifier_match_key_pending_idx",
  },
  set: `identifier_match_key = ${STORED_KEY}`,
} as const satisfies PendingRowWalkTarget;

const createCitationIdentifierMatchKeyBackfill = ({
  batchSize = BATCH,
  ...options
}: PendingRowBackfillOptions = {}) =>
  createPendingRowBackfill(
    {
      name: "citation-identifier-match-key",
      introducedBy: CITATION_IDENTIFIER_MATCH_KEY_MIGRATION,
      tableName: "case_law_citations",
      pending: CITATION_MATCH_KEY_PENDING,
      reason: "citations stored before their match key await it",
      batchSize,
      walk: {
        pick: CITATION_MATCH_KEY_WALK.pick,
        set: CITATION_MATCH_KEY_WALK.set,
        probe: (owed) =>
          `SELECT 1 FROM public.case_law_citations WHERE ${owed} ORDER BY id LIMIT 1`,
      },
    },
    options,
  );

export const CITATION_IDENTIFIER_MATCH_KEY_BACKFILL =
  createCitationIdentifierMatchKeyBackfill();
