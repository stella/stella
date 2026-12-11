import { panic } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { PUBLISHER_GATES } from "@stll/case-law-ingestion-core/publisher-gates";

import { decisionRecoveryRowFingerprint } from "@/api/handlers/case-law/ingestion/pipeline/recovery-fence";
import { discoverDecisionSupplementHolders } from "@/api/handlers/case-law/ingestion/supplement-holder-discovery";
import type { CaseLawScriptHandles } from "@/api/lib/case-law/maintenance-lane";
import {
  caseLawPayloadOwnerFromSelection,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import { publishedCaseLawDecisionSqlFor } from "@/api/lib/case-law/published-decisions-sql";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import {
  RESTORATION_PLAN_HOLDER_CAP,
  restorationDigest,
  restorationIdentitySchema,
  type RestorationPlanReader,
} from "@/api/scripts/decision-body-restoration-plan";

const count = v.pipe(v.number(), v.integer(), v.minValue(0));
const observedSchema = v.object({
  id: v.string(),
  identity: v.nullable(restorationIdentitySchema),
  adapterKey: v.string(),
  contentHash: v.nullable(v.string()),
  rowFingerprint: v.string(),
  pointers: v.array(v.nullable(v.string())),
  uploadPointers: v.array(v.string()),
  payloadAddressPresent: v.boolean(),
  counts: v.record(v.string(), count),
  hasAnalysis: v.boolean(),
  published: v.boolean(),
  provisionState: v.nullable(v.record(v.string(), v.unknown())),
});

/** All SQL uses explicit ids or the source/language/docket companion key. */
export const restorationPlanReader = ({
  rootDb,
  ingestionDb,
}: CaseLawScriptHandles): RestorationPlanReader => ({
  schemaRevision: async () => {
    const rows = await rootDb.execute(sql`
      SELECT current_database() AS database,
        coalesce(jsonb_agg(jsonb_build_array(id::text, name, hash, created_at::text)
          ORDER BY id), '[]'::jsonb) AS ledger
      FROM drizzle.__drizzle_migrations
    `);
    const snapshot = v.parse(
      v.object({
        database: v.pipe(v.string(), v.minLength(1)),
        ledger: v.array(
          v.tuple([
            v.string(),
            v.nullable(v.string()),
            v.string(),
            v.nullable(v.string()),
          ]),
        ),
      }),
      rows.at(0),
    );
    return {
      type: "applied-migration-ledger",
      database: snapshot.database,
      ledgerSchema: "drizzle",
      ledgerTable: "__drizzle_migrations",
      orderedLedgerSha256: restorationDigest(JSON.stringify(snapshot.ledger)),
      rowCount: snapshot.ledger.length,
      lastLedgerName: snapshot.ledger.at(-1)?.[1] ?? null,
    };
  },
  requestIntervalMs: PUBLISHER_GATES["justice-sk"].intervalMs,
  pointerKind: (pointer) =>
    parseCorpusLocation(pointer).type === "packed" ? "packed" : "object",
  observe: async (id) => {
    const rows = await rootDb.execute(sql`
      SELECT id::text AS id,
        (SELECT adapter_key FROM case_law_sources WHERE id = case_law_decisions.source_id) AS "adapterKey",
        jsonb_build_object('sourceId', source_id::text,
          'sourceDocumentId', source_document_id, 'sourceRawS3Key', source_raw_s3_key,
          'documentUrl', document_url, 'courtId', court_id,
          'caseNumber', case_number, 'language', language) AS identity,
        content_hash AS "contentHash", ${decisionRecoveryRowFingerprint()} AS "rowFingerprint",
        jsonb_build_array(text_s3_key, normalized_s3_key, ast_s3_key) AS pointers,
        coalesce((SELECT jsonb_agg(k ORDER BY k) FROM case_law_corpus_upload_intents i
          CROSS JOIN LATERAL unnest(ARRAY[i.text_s3_key,i.normalized_s3_key,i.ast_s3_key]) AS k
          WHERE i.decision_id = case_law_decisions.id AND i.status = 'active'), '[]'::jsonb) AS "uploadPointers",
        -- Any stored bytes count as payload evidence for restoration.
        (text_s3_key IS NOT NULL OR ast_s3_key IS NOT NULL OR octet_length(fulltext) > 0) IS TRUE AS "payloadAddressPresent",
        analysis IS NOT NULL AS "hasAnalysis",
        (SELECT jsonb_build_object('generation', generation::text,
          'publishedInputDigest', encode(published_input_digest, 'hex'),
          'desiredInputDigest', encode(desired_input_digest, 'hex'),
          'publishedRevision', published_revision,
          'rowCount', row_count, 'workStatus', work_status,
          'hasLease', lease_token IS NOT NULL)
          FROM case_law_provision_extractions WHERE decision_id = case_law_decisions.id) AS "provisionState",
        -- Published with its text shown: a withdrawn body is restored only by
        -- its withdrawal's owner, never planned here.
        ((${sql.raw(publishedCaseLawDecisionSqlFor("case_law_decisions"))}) AND text_withdrawn_at IS NULL) AS published,
        jsonb_build_object(
          'outgoingCitations', (SELECT count(*)::int FROM case_law_citations WHERE citing_decision_id = case_law_decisions.id),
          'citationReviews', (SELECT count(*)::int FROM case_law_citation_reviews WHERE citing_decision_id = case_law_decisions.id),
          'doctrineReviews', (SELECT count(*)::int FROM case_law_citation_doctrine_reviews WHERE citing_decision_id = case_law_decisions.id),
          'provisionRows', (SELECT count(*)::int FROM case_law_provision_citations WHERE decision_id = case_law_decisions.id),
          'decisionReviews', (SELECT count(*)::int FROM case_law_decision_reviews WHERE reviewing_decision_id = case_law_decisions.id),
          'anchorRedirects', (SELECT count(*)::int FROM case_law_decision_anchor_redirects WHERE decision_id = case_law_decisions.id)
        ) AS counts
      FROM case_law_decisions WHERE id = ${id}::uuid
    `);
    const row = rows.at(0);
    if (row === undefined) {
      return null;
    }
    const identity = v.safeParse(restorationIdentitySchema, row["identity"]);
    return v.parse(observedSchema, {
      ...row,
      identity: identity.success ? identity.output : null,
    });
  },
  companions: async (entry) => {
    const rows = await rootDb.execute(sql`
      SELECT id::text AS id FROM case_law_decisions
      WHERE source_id = ${entry.publisher.sourceId}::uuid
        AND language = ${entry.publisher.language}
        AND case_number = ${entry.publisher.caseNumber}
        AND court_id = ${entry.classification.attachedCourtId}
        AND id <> ${entry.decisionId}::uuid
        AND redacted_at IS NULL
        AND text_withdrawn_at IS NULL
      ORDER BY id LIMIT 2
    `);
    return rows.map((row) => v.parse(v.object({ id: v.string() }), row).id);
  },
  holders: async (id) =>
    (
      await discoverDecisionSupplementHolders({
        decisionId: brandPersistedCaseLawDecisionId(id),
        scopedDb: ingestionDb,
        consistency: "snapshot",
        maxRows: RESTORATION_PLAN_HOLDER_CAP + 1,
      })
    ).map((row) => row.id),
  text: async (row) => {
    if (!row.published) {
      return panic("Selected decision is not published");
    }
    return await readAdmittedCaseLawPayload(
      caseLawPayloadOwnerFromSelection({
        decisionId: row.id,
        generation: row.rowFingerprint,
      }),
      async ({ readCorpusText }) => {
        const pointer = row.pointers.at(0);
        if (pointer !== null && pointer !== undefined) {
          return await readCorpusText(pointer, {
            readTombstones: async (locations) =>
              await ingestionDb(
                async (tx) => await corpusTombstoneReaderForTx(tx)(locations),
              ),
          });
        }
        const rows = await rootDb.execute(sql`
          SELECT fulltext FROM case_law_decisions
          WHERE id = ${row.id}::uuid
            AND ${sql.raw(publishedCaseLawDecisionSqlFor("case_law_decisions"))}
            AND text_withdrawn_at IS NULL
            AND ${decisionRecoveryRowFingerprint()} = ${row.rowFingerprint}
        `);
        const text = v.parse(
          v.object({ fulltext: v.nullable(v.string()) }),
          rows.at(0),
        ).fulltext;
        return text ?? panic("Selected decision has no readable text");
      },
    );
  },
});
