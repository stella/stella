import { panic } from "better-result";
import { eq, type SQL, sql } from "drizzle-orm";
import * as v from "valibot";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  caseLawCitations,
  caseLawCorpusPackRefs,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawSearchDocuments,
  corpusIndexGenerations,
  schedulerJobs,
} from "@/api/db/schema";
import { citationReferenceIdentity } from "@/api/handlers/case-law/citations/decision-references";
import { toSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { PACK_MEMBER_POINTER } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import type { CORPUS_INDEX_ACTIVE_GENERATION_STATUSES } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { corpusIndexProjectionTarget } from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  PACK_MEMBER_KINDS,
  type PackMemberKind,
} from "@/api/lib/legal-search/corpus-pack";
import { BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill";
import {
  REDACTION_TOMBSTONE_BACKFILL_JOB_ID,
  REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE as PAGE_SIZE,
} from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill-job";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import { withoutTriggers } from "./corpus-seed";

export type RedactionTombstoneScenario = {
  type: "redaction-tombstones";
  rows: number;
  cohort: "repair" | "inline-raw" | "settled";
};

/** A case-law generation that takes every canonical change, and its status. */
type ActiveCaseLawGeneration = {
  generation: Extract<
    keyof typeof CORPUS_INDEX_MANIFESTS,
    `case_law_${string}`
  >;
  status: (typeof CORPUS_INDEX_ACTIVE_GENERATION_STATUSES)[number];
};

/**
 * The registry the redaction measurement runs against: the serving
 * generation and the one building beside it. Each takes the tombstone's
 * erasure in the repair's own transaction, so the measured page includes it.
 */
export const REDACTION_ACTIVE_GENERATIONS = [
  { generation: "case_law_v11", status: "serving" },
  { generation: "case_law_v7", status: "building" },
] as const satisfies readonly ActiveCaseLawGeneration[];

type RedactionSeedOptions = {
  /**
   * Generations to register, each holding an applied copy of every live
   * decision of the population. None leaves the registry as the clone has it.
   */
  generations?: readonly ActiveCaseLawGeneration[];
};

/** The decisions' jurisdiction, which routes their copies. */
const JURISDICTION = "CZE";

const SOURCE_ID = toSafeId<"caseLawSource">(
  "01890000-00d3-7000-8000-000000000000",
);
const COHORT_CODES = {
  repair: 0,
  "inline-raw": 1,
  settled: 2,
} as const satisfies Record<RedactionTombstoneScenario["cohort"], number>;
const CONTROL_CASE_NUMBER = "Live control";

/**
 * Each population gets decision ids of its own. A measured run leaves desired
 * projection states behind that only a retired generation may purge, so a
 * population reusing the previous one's ids would start from its states.
 */
const populationIds = ({ rows, cohort }: RedactionTombstoneScenario) => {
  const thousands = rows / 1000;
  if (!Number.isInteger(thousands) || thousands < 1 || thousands > 0xff) {
    return panic(
      "Redaction measurement rows must be whole thousands up to 255,000",
    );
  }
  const group = (0x80_00 + COHORT_CODES[cohort] * 0x1_00 + thousands)
    .toString(16)
    .padStart(4, "0");
  return {
    decisionPrefix: `01890000-00d4-7000-${group}-`,
    controlId: toSafeId<"caseLawDecision">(
      `01890000-00d5-7000-${group}-000000000001`,
    ),
    pageEnd: toSafeId<"caseLawDecision">(
      `01890000-00d4-7000-${group}-${String(PAGE_SIZE).padStart(12, "0")}`,
    ),
  };
};
const CONSTRAINT = "case_law_decisions_redacted_payload_erased";
const LEASE = "query-perf-redaction";

// One pack per live audited decision. PostgreSQL fills in the decision id
// while generating the population, keeping the address grammar with the writer.
const PACK_KEY_PATTERN = "fixture/pack/%s";
const packedLocation = (kind: PackMemberKind, decisionId: SQL) => {
  const pattern = formatCorpusLocation({
    type: "packed",
    packKey: PACK_KEY_PATTERN,
    offset: PACK_MEMBER_KINDS.indexOf(kind) * 1024,
    length: 1024,
    sha256: "a".repeat(64),
  });
  return sql`format(${pattern}, ${decisionId})`;
};

/** Keeps one insert's parameters under the protocol's limit of 65,535. */
const CITATIONS_PER_INSERT = 5000;

/** One citation by ECLI of each decision, from the one a page after it. */
const seededCitations = ({
  rows,
  decisionPrefix,
}: {
  rows: number;
  decisionPrefix: string;
}): (typeof caseLawCitations.$inferInsert)[] => {
  const suffix = (n: number) => String(n).padStart(12, "0");
  return Array.from({ length: rows - PAGE_SIZE }, (_, index) => {
    const citedId = `${decisionPrefix}${suffix(index + 1)}`;
    const ecli = `ECLI:CZ:QP:2026:${citedId}`;
    return {
      id: toSafeId<"caseLawCitation">(`01890000-da${citedId.slice(11)}`),
      citingDecisionId: toSafeId<"caseLawDecision">(
        `${decisionPrefix}${suffix(index + 1 + PAGE_SIZE)}`,
      ),
      citedDecisionId: toSafeId<"caseLawDecision">(citedId),
      citationText: ecli,
      citationKey: citationReferenceIdentity({
        citationText: ecli,
        identifierType: DECISION_IDENTIFIER_TYPES.ECLI,
        identifierValue: ecli,
        citedCourtCountry: null,
        citingJurisdiction: JURISDICTION,
      }).citationKey,
      identifierType: DECISION_IDENTIFIER_TYPES.ECLI,
      // As the identifiers above are stored.
      normalizedIdentifierValue: ecli,
      resolutionStatus: "resolved",
      resolutionAttemptedAt: new Date("2026-01-01T00:00:00.000Z"),
    };
  });
};

/** Times one seed step, so a slow reseed names the step that spends it. */
const seedStep = async <T>(step: string, operation: () => Promise<T>) => {
  const started = performance.now();
  try {
    return await operation();
  } finally {
    process.stdout.write(
      `${JSON.stringify({
        event: "redaction_seed_step",
        step,
        ms: Math.round(performance.now() - started),
      })}\n`,
    );
  }
};

/** One hex digit per generation keeps each generation's copy ids apart. */
const COPY_ID_DIGITS = "abcdef";

/**
 * Registers the generations and gives each live decision of the source an
 * applied copy in every one of them, as the projector leaves a settled
 * decision: an applied revision, and a state whose desired and applied
 * upsert agree. A tombstoned decision has nothing left to erase, so it gets
 * none. Rows are written in their final state with the guard triggers off.
 */
const seedActiveGenerationCopies = async (
  database: GatedTestDb,
  generations: readonly ActiveCaseLawGeneration[],
) => {
  if (generations.length > COPY_ID_DIGITS.length) {
    panic("Redaction measurement registers at most six generations");
  }
  await withoutTriggers(database, async (tx) => {
    await tx
      .insert(corpusIndexGenerations)
      .values(
        generations.map(({ generation, status }) => ({
          family: "case_law" as const,
          generation,
          cluster: CORPUS_INDEX_MANIFESTS[generation].cluster,
          manifestDigest: corpusIndexManifestDigest(
            CORPUS_INDEX_MANIFESTS[generation],
          ),
          status,
        })),
      )
      // Every population in a clone shares the registry.
      .onConflictDoNothing();
    for (const [position, { generation }] of generations.entries()) {
      const digit = COPY_ID_DIGITS.charAt(position);
      // The index the write side targets for the decisions' jurisdiction.
      const { indexId } = corpusIndexProjectionTarget(
        CORPUS_INDEX_MANIFESTS[generation],
        JURISDICTION,
      );
      const copyId = sql`('01890000-0' || ${digit}::text || substr(decision.id::text, 12))::uuid`;
      const fingerprint = sql`md5(${generation}::text || ':' || decision.id::text) || md5(decision.id::text || ':' || ${generation}::text)`;
      const live = sql`decision.source_id = ${SOURCE_ID} AND decision.redacted_at IS NULL`;
      // db-await-in-loop: at most six generations, each one revision per live decision.
      await tx.execute(sql`INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         expected_document_count, append_started_at, append_committed_at,
         applied_at, created_at, updated_at)
        SELECT ${copyId}, 'case_law', ${generation}, decision.id, 1, ${fingerprint},
          ${indexId}, 'applied', 3, '2026-01-01'::timestamptz, '2026-01-01'::timestamptz,
          '2026-01-01'::timestamptz, '2026-01-01'::timestamptz, '2026-01-01'::timestamptz
        FROM case_law_decisions decision WHERE ${live}`);
      // db-await-in-loop: the states name the revisions written just above.
      await tx.execute(sql`INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         desired_fingerprint, desired_index_id, work_status, applied_action,
         applied_epoch, applied_revision, applied_fingerprint, applied_index_id,
         applied_at, created_at, updated_at)
        SELECT 'case_law', ${generation}, decision.id, 'upsert', 1, ${fingerprint},
          ${indexId}, 'eligible', 'upsert', 1, ${copyId}, ${fingerprint}, ${indexId},
          '2026-01-01'::timestamptz, '2026-01-01'::timestamptz, '2026-01-01'::timestamptz
        FROM case_law_decisions decision WHERE ${live}`);
    }
  });
};

/** Restore historical rows only in the disposable measurement database. */
export const seedRedactionTombstoneScenario = async (
  database: GatedTestDb,
  scenario: RedactionTombstoneScenario,
  { generations = [] }: RedactionSeedOptions = {},
) => {
  const { rows, cohort } = scenario;
  const pointerColumns = PACK_MEMBER_KINDS.map((kind) =>
    sql.identifier(PACK_MEMBER_POINTER[kind].name),
  );
  const pointers = PACK_MEMBER_KINDS.map((kind) =>
    cohort === "repair" ? packedLocation(kind, sql`decision_id`) : sql`NULL`,
  );
  const members = PACK_MEMBER_KINDS.map(
    (kind) => sql`(${kind}::text, ${PACK_MEMBER_POINTER[kind]})`,
  );
  const { decisionPrefix, controlId, pageEnd } = populationIds(scenario);
  // A decision's epoch is never below a desired state's, and states start at 1.
  const projectionEpoch = generations.length > 0 ? 1 : 0;
  await seedStep(
    "delete scheduler rows",
    async () =>
      await database.execute(
        sql`DELETE FROM scheduler_jobs WHERE id LIKE 'query-perf-redaction-background:%'`,
      ),
  );
  await seedStep(
    "delete upload intents",
    async () =>
      await database.execute(sql`DELETE FROM case_law_corpus_upload_intents WHERE decision_id IN
    (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID})`),
  );
  // Pack references have no cascading foreign key.
  await seedStep(
    "delete pack references",
    async () =>
      await database.execute(sql`DELETE FROM case_law_corpus_pack_refs WHERE decision_id IN
    (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID})`),
  );
  // The previous population's own rows go set-based first, so the source's
  // per-row cascade below only probes the decisions' child tables.
  await seedStep(
    "delete provision citations",
    async () =>
      await database.execute(sql`DELETE FROM case_law_provision_citations WHERE decision_id IN
    (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID})`),
  );
  await seedStep(
    "delete identifiers",
    async () =>
      await database.execute(sql`DELETE FROM case_law_decision_identifiers WHERE decision_id IN
    (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID})`),
  );
  await seedStep(
    "delete search documents",
    async () =>
      await database.execute(sql`DELETE FROM case_law_search_documents WHERE decision_id IN
    (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID})`),
  );
  await seedStep(
    "delete index jobs",
    async () =>
      await database.execute(sql`DELETE FROM case_law_index_jobs WHERE decision_id IN
    (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID})`),
  );
  await seedStep(
    "delete citations",
    async () =>
      await database.execute(sql`DELETE FROM case_law_citations WHERE citing_decision_id IN
    (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID})`),
  );
  await seedStep(
    "delete source",
    async () =>
      await database.execute(
        sql`DELETE FROM case_law_sources WHERE id = ${SOURCE_ID}`,
      ),
  );
  const definition = v
    .parse(
      v.object({ definition: v.string() }),
      executedRows(
        await database.execute(sql`SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid = 'case_law_decisions'::regclass AND conname = ${CONSTRAINT}`),
      ).at(0),
    )
    .definition.replace(/ NOT VALID$/u, "");
  await seedStep(
    "insert population",
    async () =>
      await database.transaction(async (tx) => {
        await tx.execute(
          sql`ALTER TABLE case_law_decisions DISABLE TRIGGER USER`,
        );
        await tx.execute(
          sql`ALTER TABLE case_law_index_jobs DISABLE TRIGGER USER`,
        );
        await tx.execute(
          sql`ALTER TABLE case_law_search_documents DISABLE TRIGGER USER`,
        );
        await tx.execute(
          sql`ALTER TABLE case_law_corpus_upload_intents DISABLE TRIGGER USER`,
        );
        await tx.execute(
          sql`ALTER TABLE case_law_decision_identifiers DISABLE TRIGGER USER`,
        );
        await tx.execute(
          sql`ALTER TABLE case_law_provision_citations DISABLE TRIGGER USER`,
        );
        await tx.execute(
          sql`ALTER TABLE case_law_decisions DROP CONSTRAINT case_law_decisions_redacted_payload_erased`,
        );
        await seedStep(
          "insert case_law_sources",
          async () =>
            await tx.execute(sql`INSERT INTO case_law_sources (id, adapter_key, name, enabled)
      VALUES (${SOURCE_ID}, 'query-perf-redaction', 'Redaction measurement', false)`),
        );
        await seedStep(
          "insert decisions",
          async () =>
            await tx.execute(sql`INSERT INTO case_law_decisions
      (id, source_id, case_number, docket_family_key, country, court, language, fulltext, source_raw,
       ${sql.join(pointerColumns, sql`, `)}, redacted_at, projection_epoch)
      SELECT decision_id,
        ${SOURCE_ID}::uuid, 'Measurement ' || n, NULL, 'CZE', 'Measurement court', 'cs',
        CASE WHEN n <= ${PAGE_SIZE}::integer AND ${cohort} = 'repair' THEN 'Rozhodnutí o náhradě nákladů.' ELSE NULL END,
        CASE WHEN n <= ${PAGE_SIZE}::integer AND ${cohort} <> 'settled' THEN
          (SELECT string_agg(md5(n::text || ':' || part::text), '') FROM generate_series(1, 128) part)
          ELSE NULL END,
        ${sql.join(pointers, sql`, `)},
        CASE WHEN ${cohort} = 'repair' THEN NULL ELSE '2026-01-01'::timestamptz END,
        ${projectionEpoch}
      FROM (SELECT n, (${decisionPrefix} || lpad(n::text, 12, '0'))::uuid AS decision_id
        FROM generate_series(1, ${rows}::integer) n) population`),
        );
        await seedStep(
          "insert case_law_corpus_pack_refs",
          async () =>
            await tx.execute(sql`INSERT INTO case_law_corpus_pack_refs
      (decision_id, kind, pack_key, location)
      SELECT id, member.kind, format(${PACK_KEY_PATTERN}, id), member.location
      FROM case_law_decisions
      CROSS JOIN LATERAL (VALUES ${sql.join(members, sql`, `)}) member(kind, location)
      WHERE source_id = ${SOURCE_ID} AND redacted_at IS NULL`),
        );
        await seedStep(
          "insert control decision",
          async () =>
            await tx.execute(sql`INSERT INTO case_law_decisions
      (id, source_id, case_number, docket_family_key, country, court, language, fulltext, source_raw, projection_epoch)
      VALUES (${controlId}, ${SOURCE_ID}, ${CONTROL_CASE_NUMBER}, NULL, 'CZE', 'Measurement court', 'cs', 'Live text', 'Live publisher payload', ${projectionEpoch})`),
        );
        await seedStep(
          "insert case_law_search_documents",
          async () =>
            await tx.execute(sql`INSERT INTO case_law_search_documents (decision_id, searchable_text)
      SELECT id, 'Searchable fixture text' FROM case_law_decisions WHERE source_id = ${SOURCE_ID}`),
        );
        await seedStep(
          "insert case_law_corpus_upload_intents",
          async () =>
            await tx.execute(sql`INSERT INTO case_law_corpus_upload_intents
      (id, decision_id, text_s3_key, normalized_s3_key, ast_s3_key, lease_expires_at, status, next_cleanup_at)
      SELECT ('01890000-00d6-7000-8000-' || lpad(n::text, 12, '0'))::uuid,
        (${decisionPrefix} || lpad(n::text, 12, '0'))::uuid,
        'fixture/reserved/text/' || n, 'fixture/reserved/sections/' || n, 'fixture/reserved/ast/' || n,
        '2026-01-01'::timestamptz, CASE WHEN ${cohort} = 'repair' THEN 'active' ELSE 'cleanup' END, CASE WHEN ${cohort} = 'repair' THEN NULL ELSE '2026-01-01'::timestamptz END FROM generate_series(1, ${rows}::integer) n`),
        );
        await seedStep(
          "insert audit rows",
          async () =>
            await tx.execute(sql`INSERT INTO case_law_index_jobs (id, decision_id, operation, status, created_at)
      SELECT ('01890000-00d7-7000-8000-' || right(id::text, 12))::uuid, id, 'redact', 'succeeded', '2026-01-01'::timestamptz
      FROM case_law_decisions WHERE source_id = ${SOURCE_ID} AND id <> ${controlId}`),
        );
        await seedStep(
          "insert page audit rows",
          async () =>
            await tx.execute(sql`INSERT INTO case_law_index_jobs (id, decision_id, operation, status, created_at)
      SELECT ('01890000-00d8-7000-8000-' || right(id::text, 12))::uuid, id, 'redact', 'succeeded', '2026-01-02'::timestamptz
      FROM case_law_decisions WHERE source_id = ${SOURCE_ID} AND id <= ${pageEnd}`),
        );
        // Every decision states an identifier and cites a provision, as
        // published decisions do: the projection reads both by decision.
        await seedStep(
          "insert case_law_decision_identifiers",
          async () =>
            await tx.execute(sql`INSERT INTO case_law_decision_identifiers
      (decision_id, type, value, normalized_value)
      SELECT id, 'ecli', 'ECLI:CZ:QP:2026:' || id::text, 'ECLI:CZ:QP:2026:' || id::text
      FROM case_law_decisions WHERE source_id = ${SOURCE_ID}`),
        );
        await seedStep(
          "insert case_law_provision_citations",
          async () =>
            await tx.execute(sql`INSERT INTO case_law_provision_citations
      (id, decision_id, jurisdiction, work_identifier, work_number, work_year, work_collection,
       unit, section, work_eli, anchor, span_start, span_end, sentence_text, confidence)
      SELECT ('01890000-d9' || substr(id::text, 12))::uuid, id, 'CZE', '89/2012 Sb.', 89, 2012, 'Sb.',
        'section', 1, '/eli/cz/sb/2012/89', 's1', 0, 5, 'Citation', 1
      FROM case_law_decisions WHERE source_id = ${SOURCE_ID}`),
        );
        // Every decision is cited once by its ECLI, the page's by decisions
        // past the page: a tombstone decides the citations it answered again.
        await seedStep("insert case_law_citations", async () => {
          const citations = seededCitations({ rows, decisionPrefix });
          for (
            let start = 0;
            start < citations.length;
            start += CITATIONS_PER_INSERT
          ) {
            await tx
              .insert(caseLawCitations)
              .values(citations.slice(start, start + CITATIONS_PER_INSERT));
          }
        });
        await tx.execute(
          sql`ALTER TABLE case_law_decisions ADD CONSTRAINT case_law_decisions_redacted_payload_erased ${sql.raw(definition)} NOT VALID`,
        );
        await tx.execute(
          sql`ALTER TABLE case_law_provision_citations ENABLE TRIGGER USER`,
        );
        await tx.execute(
          sql`ALTER TABLE case_law_decision_identifiers ENABLE TRIGGER USER`,
        );
        await tx.execute(
          sql`ALTER TABLE case_law_corpus_upload_intents ENABLE TRIGGER USER`,
        );
        await tx.execute(
          sql`ALTER TABLE case_law_search_documents ENABLE TRIGGER USER`,
        );
        await tx.execute(
          sql`ALTER TABLE case_law_index_jobs ENABLE TRIGGER USER`,
        );
        await tx.execute(
          sql`ALTER TABLE case_law_decisions ENABLE TRIGGER USER`,
        );
        await seedStep(
          "insert scheduler_jobs",
          async () =>
            await tx.execute(sql`INSERT INTO scheduler_jobs (id, task, schedule, next_run_at, enabled)
      SELECT 'query-perf-redaction-background:' || n, 'noop', '{"type":"interval","everyMs":60000}'::jsonb,
        '2026-01-10'::timestamptz, false FROM generate_series(1, ${rows}::integer) n`),
        );
        await tx
          .insert(schedulerJobs)
          .values({
            id: REDACTION_TOMBSTONE_BACKFILL_JOB_ID,
            task: BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
            schedule: { type: "interval", everyMs: 60_000 },
            lockedBy: LEASE,
            lockedAt: new Date("2026-01-10T12:00:00Z"),
            lockedUntil: new Date("2026-01-10T12:05:00Z"),
            nextRunAt: new Date("2026-01-10T12:00:00Z"),
            payload: { cursor: null },
          })
          .onConflictDoUpdate({
            target: schedulerJobs.id,
            set: {
              lockedBy: LEASE,
              lockedAt: new Date("2026-01-10T12:00:00Z"),
              lockedUntil: new Date("2026-01-10T12:05:00Z"),
              payload: { cursor: null },
              enabled: true,
            },
          });
      }),
  );
  const referenceCount = await database.$count(
    caseLawCorpusPackRefs,
    sql`${caseLawCorpusPackRefs.decisionId} IN
      (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID})`,
  );
  if (
    referenceCount !==
    (cohort === "repair" ? rows * PACK_MEMBER_KINDS.length : 0)
  ) {
    panic(
      `Unexpected redaction seed pack reference count: ${String(referenceCount)}`,
    );
  }
  // Every population starts unprocessed: no desired state or signal change of
  // an earlier run may name its decisions.
  const leftovers = v.parse(
    v.object({ states: v.number(), signals: v.number() }),
    executedRows(
      await database.execute(sql`SELECT
        (SELECT count(*)::int FROM corpus_index_projection_states
          WHERE family = 'case_law' AND entity_id IN
            (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID})) AS states,
        (SELECT count(*)::int FROM case_law_ranking_signal_changes WHERE decision_id IN
          (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID})) AS signals`),
    ).at(0),
  );
  if (leftovers.states !== 0 || leftovers.signals !== 0) {
    panic(
      `Redaction measurement seed kept ${String(leftovers.states)} projection states and ${String(leftovers.signals)} signal changes`,
    );
  }
  if (generations.length > 0) {
    await seedStep(
      "insert active generation copies",
      async () => await seedActiveGenerationCopies(database, generations),
    );
  }
  for (const table of [
    "case_law_decisions",
    "case_law_citations",
    "case_law_index_jobs",
    "case_law_search_documents",
    "case_law_corpus_upload_intents",
    "case_law_corpus_pack_refs",
    "scheduler_jobs",
    ...(generations.length > 0
      ? [
          "corpus_index_generations",
          "corpus_index_projection_intents",
          "corpus_index_projection_states",
        ]
      : []),
  ]) {
    // db-await-in-loop: fixed fixture tables need fresh statistics at each population size.
    await seedStep(
      `vacuum ${table}`,
      async () => await database.execute(sql.raw(`VACUUM (ANALYZE) ${table}`)),
    );
  }
  // The planner reads both by decision only with their statistics current.
  await seedStep(
    "analyze case_law_decision_identifiers",
    async () =>
      await database.execute(sql`ANALYZE case_law_decision_identifiers`),
  );
  await seedStep(
    "analyze case_law_provision_citations",
    async () =>
      await database.execute(sql`ANALYZE case_law_provision_citations`),
  );
};

/** Desired erasures the run left for the decisions it tombstoned, per generation. */
export const redactionPageErasures = async (database: GatedTestDb) =>
  v.parse(
    v.array(v.object({ generation: v.string(), erasures: v.number() })),
    executedRows(
      await database.execute(sql`SELECT state.generation, count(*)::int AS erasures
        FROM corpus_index_projection_states state
        JOIN case_law_decisions decision ON decision.id = state.entity_id
        WHERE state.family = 'case_law' AND state.desired_action = 'erase'
          AND decision.source_id = ${SOURCE_ID}
          AND decision.redacted_at = '2026-01-02'::timestamptz
        GROUP BY state.generation ORDER BY state.generation LIMIT 16`),
    ),
  );

/** A full page, the inline cleanup and the non-audited control must all be exercised. */
export const redactionTombstonePageCompleted = async (
  database: GatedTestDb,
) => {
  const job =
    (
      await database
        .select({ payload: schedulerJobs.payload })
        .from(schedulerJobs)
        .where(eq(schedulerJobs.id, REDACTION_TOMBSTONE_BACKFILL_JOB_ID))
    ).at(0) ?? panic("Missing measured redaction job");
  // The seeded population names its own ids: the control row by its case
  // number, and the page as the first audited decisions.
  const controlId =
    (
      await database
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(
          sql`${caseLawDecisions.sourceId} = ${SOURCE_ID} AND ${caseLawDecisions.caseNumber} = ${CONTROL_CASE_NUMBER}`,
        )
        .limit(1)
    ).at(0)?.id ?? panic("Missing redaction measurement control");
  const pageEnd =
    (
      await database
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(
          sql`${caseLawDecisions.sourceId} = ${SOURCE_ID} AND ${caseLawDecisions.id} <> ${controlId}`,
        )
        .orderBy(caseLawDecisions.id)
        .limit(1)
        .offset(PAGE_SIZE - 1)
    ).at(0)?.id ?? panic("Missing redaction measurement page");
  const repaired = await database.$count(
    caseLawDecisions,
    sql`${caseLawDecisions.sourceId} = ${SOURCE_ID} AND ${caseLawDecisions.id} <= ${pageEnd} AND ${caseLawDecisions.redactedAt} = '2026-01-02'::timestamptz`,
  );
  const pointers = await database.$count(
    caseLawCorpusUploadIntents,
    sql`${caseLawCorpusUploadIntents.decisionId} <= ${pageEnd} AND
      ${caseLawCorpusUploadIntents.textS3Key} = ${packedLocation("text", sql`${caseLawCorpusUploadIntents.decisionId}`)} AND ${caseLawCorpusUploadIntents.status} = 'cleanup'`,
  );
  const activeReservations = await database.$count(
    caseLawCorpusUploadIntents,
    sql`${caseLawCorpusUploadIntents.status} = 'active' AND ${caseLawCorpusUploadIntents.decisionId} IN
    (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID} AND id <= ${pageEnd})`,
  );
  return (
    activeReservations === 0 &&
    pointers === repaired &&
    (await database.$count(
      caseLawCorpusPackRefs,
      sql`${caseLawCorpusPackRefs.decisionId} IN
      (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID} AND id <= ${pageEnd})`,
    )) === 0 &&
    job.payload?.["cursor"] === pageEnd &&
    executedRows(
      await database.execute(sql`SELECT 1 FROM case_law_decisions
      WHERE source_id = ${SOURCE_ID} AND id <= ${pageEnd}
        AND (redacted_at IS NULL OR source_raw IS NOT NULL OR fulltext IS NOT NULL OR text_s3_key IS NOT NULL OR normalized_s3_key IS NOT NULL OR ast_s3_key IS NOT NULL)`),
    ).length === 0 &&
    (await database.$count(
      caseLawSearchDocuments,
      sql`${caseLawSearchDocuments.decisionId} IN
      (SELECT id FROM case_law_decisions WHERE source_id = ${SOURCE_ID} AND id <= ${pageEnd})`,
    )) === 0 &&
    (await database.$count(
      caseLawDecisions,
      sql`${caseLawDecisions.id} = ${controlId} AND ${caseLawDecisions.sourceRaw} = 'Live publisher payload'`,
    )) === 1 &&
    (await database.$count(
      caseLawSearchDocuments,
      eq(caseLawSearchDocuments.decisionId, controlId),
    )) === 1
  );
};
