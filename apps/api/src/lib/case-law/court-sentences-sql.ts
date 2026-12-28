// parser-output-unchanged: database predicates reached through schema imports; no adapter parses or emits them.
import { type SQL, sql } from "drizzle-orm";

import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import { publishedCaseLawDecisionSqlFor } from "@/api/lib/case-law/published-decisions-sql";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution-sql";

/**
 * The sources whose attached records are a court's own legal sentences about
 * a decision, never text of it. The companion sources of
 * `HELD_DECISION_ATTACHMENTS` are the same list.
 */
export const COURT_SENTENCE_SOURCE_KEYS = [
  IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES,
] as const;

const sourceKeysSql = sql.raw(
  COURT_SENTENCE_SOURCE_KEYS.map((key) => `'${key}'`).join(", "),
);

/** How an attachment names its host: by its own id, or by one retired into it. */
const HOST_JOINS = {
  direct: sql`JOIN case_law_decisions AS host
    ON host.id = attachment.host_decision_id`,
  alias: sql`JOIN case_law_decision_aliases AS alias
    ON alias.retired_decision_id = attachment.host_decision_id
  JOIN case_law_decisions AS host
    ON host.id = alias.canonical_decision_id`,
} as const;

const rowsVia = (hostJoin: SQL): SQL => sql`SELECT host.id AS host_decision_id,
    attachment.source_id,
    attachment.source_document_id,
    attachment.source_url,
    attachment.observed_at AS retrieved_at,
    attachment.metadata -> 'legalSentences' AS sentences,
    attachment.metadata -> 'keywords' -> 'values' AS keywords
  FROM case_law_held_decision_attachments AS attachment
  ${hostJoin}
  JOIN case_law_sources AS host_source ON host_source.id = host.source_id
  JOIN case_law_sources AS sentence_source ON sentence_source.id = attachment.source_id
  WHERE attachment.host_withdrawn_at IS NULL
    AND attachment.match_evidence ->> 'status' = 'matched'
    AND sentence_source.adapter_key IN (${sourceKeysSql})
    AND ${sql.raw(publishedCaseLawDecisionSqlFor("host"))}
    AND ${redistributableCaseLawSourceFor(sql`host_source.descriptor`)}
    AND ${redistributableCaseLawSourceFor(sql`sentence_source.descriptor`)}`;

/**
 * The legal sentences a published decision may be shown with: both its source
 * and the sentences' source allow redistribution, so either one withdraws
 * them. A record attached to a decision since retired belongs to the decision
 * it was retired into. The public view and the search projection read these
 * same rows.
 */
export const courtSentenceRowsSql = (): SQL =>
  sql`${rowsVia(HOST_JOINS.direct)}
  UNION ALL
  ${rowsVia(HOST_JOINS.alias)}`;
