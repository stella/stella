import { panic, Result } from "better-result";
/**
 * Seed the database with case-law decisions for local testing of the Case
 * Law feature. The default profile adds the synthetic decisions of
 * `seed-case-law-synthetic.ts`, which give the public browser enough rows to
 * page, wrap and facet. The recorded profile is reserved for public captures.
 *
 * Recorded data lives in `__fixtures__/case-law/<adapterKey>.json.gz` — one file per
 * source (cz-ns, cz-nss, cz-regional, cz-us, eu-ecj, pl-courts,
 * sk-courts, sk-us). Each fixture holds the source row plus the three
 * most recent decisions, taken verbatim from prod RDS so the dev DB
 * exercises the same shape (sections, document_ast, fulltext, metadata)
 * the readers and AI pipeline see in production.
 *
 * Prerequisites:
 *   Run seed-test-user.ts first to create the test organization.
 *
 * Usage:
 *   bun apps/api/scripts/seed-case-law.ts
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { readdir } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import {
  ADAPTER_MANIFESTS,
  FIXTURE_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";
import { logErrorOutput, printError } from "@stll/errors";
import type { PersistedDecisionAnalysis } from "@stll/legal-ast/analysis";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DecisionSection, EmptyAst } from "@stll/legal-ast/document-types";

import { withLongRunningConnection } from "@/api/db/long-running-connection";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { backfillCaseLawSlugs } from "@/api/handlers/case-law/decisions/slug-backfill";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import type { SafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import { enterCaseLawMaintenanceLane } from "@/api/lib/case-law/maintenance-lane";
import type { CaseLawWriteHandles } from "@/api/lib/case-law/maintenance-lane";
import { canonicalDecisionDate } from "@/api/lib/dates";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { readGzipJson } from "@/api/lib/gzip-json";
import { indexDecision } from "@/api/lib/legal-search/case-law-search-index";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";
import { requireLocalDevOpen } from "@/api/runtime-mode";

import { planet49CaseLawFixture } from "./seed-case-law-planet49";
import {
  readSyntheticSeedDecision,
  reservedBackfillSession,
  seedSyntheticProvisionLinks,
} from "./seed-case-law-provisions";
import type { SeededDecision } from "./seed-case-law-provisions";
import { syntheticCaseLawFixtures } from "./seed-case-law-synthetic";
import { globalSeedId } from "./seed-utils";

const FIXTURES_DIR = path.join(import.meta.dir, "__fixtures__", "case-law");
/** The scheduler's budgets for the provision state backfill's session. */
const PROVISION_BACKFILL_STATEMENT_TIMEOUT_MS = 60_000;
const PROVISION_BACKFILL_LOCK_TIMEOUT_MS = 30_000;

// The corpus is global, so its ids are the same from every organization's run.
export const sourceIdFor = (adapterKey: string) =>
  globalSeedId(`case-law-source-${adapterKey}`);

type FixtureSource = {
  adapter_key: string;
  name: string;
  enabled: boolean;
  config: Record<string, unknown> | null;
  /** Absent on the recorded sources, which predate descriptors. */
  descriptor?: CorpusSourceDescriptor;
};

export type FixtureDecision = {
  case_number: string;
  slug: string | null;
  ecli: string | null;
  court: string;
  country: string;
  language: string;
  language_group_key: string | null;
  decision_date: string | null;
  decision_type: string | null;
  fulltext: string | null;
  sections: DecisionSection[] | null;
  document_ast: DocumentAst | EmptyAst | null;
  analysis: PersistedDecisionAnalysis | null;
  parser_version: number | null;
  source_raw: string | null;
  source_raw_s3_key: string | null;
  source_raw_content_type: string | null;
  source_url: string | null;
  document_url: string | null;
  metadata: Record<string, unknown> | null;
  source_hash: string | null;
};

export type CaseLawFixture = {
  source: FixtureSource;
  decisions: FixtureDecision[];
};

/** A document's language version, independent of its shared docket number. */
const fixtureSourceDocumentId = (decision: FixtureDecision) => {
  if (decision.ecli) {
    return `ecli:${decision.ecli}:${decision.language}`;
  }
  if (decision.source_hash) {
    return `hash:${decision.source_hash}:${decision.language}`;
  }
  return null;
};

/** Reject fixtures that cannot distinguish two documents before any writes. */
export const validateFixtureDecisionIdentities = (
  fixtures: CaseLawFixture[],
) => {
  const keys = new Set<string>();
  for (const { source, decisions } of fixtures) {
    for (const decision of decisions) {
      const key = JSON.stringify([
        source.adapter_key,
        fixtureSourceDocumentId(decision) ?? [
          decision.case_number,
          decision.language,
        ],
      ]);
      if (keys.has(key)) {
        panic(
          `Ambiguous fixture decision identity: ${source.adapter_key} ${decision.case_number} ${decision.language}`,
        );
      }
      keys.add(key);
    }
  }
};

// Minimal structural schema so a malformed fixture (missing source,
// decisions not an array, missing case_number / language used to
// derive seed IDs) fails fast with a useful path. Inner JSON fields
// (sections, document_ast, analysis, metadata) are checked into the
// repo and trusted by downstream `as` narrowing.
const fixtureSchema = v.looseObject({
  source: v.looseObject({
    adapter_key: v.string(),
    name: v.string(),
    enabled: v.boolean(),
  }),
  decisions: v.array(
    v.looseObject({
      case_number: v.string(),
      language: v.string(),
    }),
  ),
});

const loadRecordedFixtures = async (): Promise<CaseLawFixture[]> => {
  const entries = await readdir(FIXTURES_DIR);
  const fixtures: CaseLawFixture[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json.gz")) {
      continue;
    }
    const parsed = await readGzipJson(path.join(FIXTURES_DIR, entry));
    const raw = v.parse(fixtureSchema, parsed);
    // SAFETY: structural fields validated by fixtureSchema; deep JSON
    // (sections, document_ast, analysis) is checked into the repo
    // and matches the prod schema by construction.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrows validated fixture; deep JSON is repo-checked, not untrusted input
    fixtures.push(raw as CaseLawFixture);
  }
  fixtures.sort((a, b) =>
    compareCodeUnit(a.source.adapter_key, b.source.adapter_key),
  );
  return fixtures;
};

const ensureSearchPreviewConfig = async (
  rootDb: CaseLawWriteHandles["rootDb"],
) => {
  await rootDb.execute(sql`CREATE EXTENSION IF NOT EXISTS unaccent`);
  await rootDb.execute(sql`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_ts_config
        WHERE cfgname = 'stella_unaccent'
          AND cfgnamespace = 'public'::regnamespace
      ) THEN
        CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple);
      END IF;
    END
    $$;
  `);
  await rootDb.execute(sql`
    ALTER TEXT SEARCH CONFIGURATION public.stella_unaccent
      ALTER MAPPING FOR
        asciiword,
        asciihword,
        hword_asciipart,
        word,
        hword,
        hword_part
      WITH unaccent, simple
  `);
};

/** The `case_law_sources` row a fixture's source seeds. */
export const fixtureSourceRow = (source: FixtureSource) => ({
  id: sourceIdFor(source.adapter_key),
  adapterKey: source.adapter_key,
  name: source.name,
  enabled: source.enabled,
  lastSyncAt:
    source.adapter_key === ADAPTER_KEYS.IT_CONSTITUTIONAL ? null : new Date(),
  config: source.config ?? {},
  descriptor: source.descriptor ?? null,
});

type FixtureDecisionRowOptions = {
  adapterKey: string;
  sourceId: SafeId<"caseLawSource">;
  decision: FixtureDecision;
};

/** The `case_law_decisions` row a fixture decision seeds. */
export const fixtureDecisionRow = ({
  adapterKey,
  sourceId,
  decision: d,
}: FixtureDecisionRowOptions) => {
  const fulltext =
    d.fulltext ?? d.sections?.map((s) => s.text).join("\n\n") ?? "";
  return {
    id: globalSeedId(
      JSON.stringify([
        "case-law-dec",
        adapterKey,
        fixtureSourceDocumentId(d) ?? [d.case_number, d.language],
      ]),
    ),
    sourceId,
    sourceDocumentId: fixtureSourceDocumentId(d),
    ...decisionDocketColumns({
      caseNumber: d.case_number,
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      country: d.country,
    }),
    slug: d.slug,
    ecli: d.ecli,
    court: d.court,
    country: d.country,
    language: d.language,
    languageGroupKey: d.language_group_key,
    // Fixtures are verbatim rows, some of them older than the write-path
    // guard; the same guard runs here so the table's bounds CHECK sees what
    // the ingest would have stored.
    decisionDate:
      d.decision_date === null
        ? null
        : canonicalDecisionDate(d.decision_date, d.country),
    decisionType: d.decision_type,
    fulltext,
    sections: d.sections,
    documentAst: d.document_ast,
    // The payload hash an ingested decision carries. Provision linking reads
    // it as part of the extraction input, and without it every decision in
    // a linked scope reads as one whose citations cannot be placed.
    contentHash: corpusContentHash({
      text: fulltext,
      sections: d.sections,
      ast: d.document_ast,
    }),
    analysis: d.analysis,
    parserVersion: d.parser_version ?? 0,
    sourceRaw: d.source_raw,
    sourceRawS3Key: d.source_raw_s3_key,
    sourceRawContentType: d.source_raw_content_type,
    sourceUrl: d.source_url,
    documentUrl: d.document_url,
    metadata: d.metadata ?? {},
    sourceHash: d.source_hash,
  };
};

// Index + slug writes target the global `case_law_*` tables, which only
// the `stella_ingestion` role may write under RLS. The decision rows below
// go in via the lane's `rootDb` (table owner), but `indexDecision` and the
// slug backfill run their writes through its ingestion-scoped handle.
export type CaseLawSeedProfile = "development" | "recorded";

type SeedFixturesOptions = {
  handles: CaseLawWriteHandles;
  profile: CaseLawSeedProfile;
};

const seedFixtures = async ({
  handles: { rootDb, ingestionDb },
  profile,
}: SeedFixturesOptions) => {
  await ensureSearchPreviewConfig(rootDb);

  const fixtures = await loadRecordedFixtures();
  if (profile === "development") {
    const italian = ADAPTER_MANIFESTS[ADAPTER_KEYS.IT_CONSTITUTIONAL];
    pushEach(fixtures, [
      ...syntheticCaseLawFixtures(),
      planet49CaseLawFixture(),
      {
        source: {
          adapter_key: italian.key,
          name: italian.name,
          enabled: false,
          config: {},
        },
        decisions: [],
      },
    ]);
  }
  validateFixtureDecisionIdentities(fixtures);
  console.log(`Found ${fixtures.length} fixtures.`);

  let totalDecisions = 0;
  let totalInserted = 0;
  const syntheticCzech: SeededDecision[] = [];

  for (const { source, decisions } of fixtures) {
    const adapterKey = source.adapter_key;

    const findSourceId = async () =>
      await rootDb.transaction(
        async (tx) =>
          await tx.query.caseLawSources.findFirst({
            where: { adapterKey: { eq: adapterKey } },
            columns: { id: true },
          }),
      );

    const existingSource = await findSourceId();
    let sourceId = existingSource?.id;
    if (!sourceId) {
      const inserted = await rootDb.transaction(
        async (tx) =>
          await tx
            .insert(caseLawSources)
            .values(fixtureSourceRow(source))
            .onConflictDoNothing()
            .returning({ id: caseLawSources.id }),
      );

      // If the insert raced with another writer (e.g. ingestion),
      // it returns no rows and the actual source id is whatever
      // that writer set. Re-read so we don't FK-violate against a
      // deterministic id that does not match what's on disk.
      sourceId = inserted.at(0)?.id ?? (await findSourceId())?.id;
      if (!sourceId) {
        panic(`Could not resolve source id for ${adapterKey}`);
      }
    }

    let inserted = 0;
    for (const d of decisions) {
      const sourceDocumentId = fixtureSourceDocumentId(d);
      const row = fixtureDecisionRow({ adapterKey, sourceId, decision: d });
      // The row arrives under its resolution write, which queues it for the
      // citations it can answer.
      const { value: result } = await runCitationGraphTransaction(
        rootDb.transaction.bind(rootDb),
        async (tx) =>
          await writeDecisionResolution(
            tx,
            [row.id],
            async (rowTx) => {
              const written = await rowTx
                .insert(caseLawDecisions)
                .values(row)
                .onConflictDoNothing()
                .returning({ id: caseLawDecisions.id });
              return { value: written, written: writtenDecisions(written) };
            },
            // A row already stored is left as it is.
            { countedInputs: "kept" },
          ),
      );

      // On conflict the insert returns no rows and the existing row
      // id is whatever the prior writer chose, not our deterministic
      // seed id. Re-query by the unique key so indexDecision targets
      // the actual row.
      let decisionId = result.at(0)?.id;
      if (!decisionId) {
        const existing = await withAggregateTransaction(
          rootDb,
          async (tx) =>
            await tx
              .select({ id: caseLawDecisions.id })
              .from(caseLawDecisions)
              .where(
                and(
                  eq(caseLawDecisions.sourceId, sourceId),
                  sourceDocumentId === null
                    ? and(
                        isNull(caseLawDecisions.sourceDocumentId),
                        eq(caseLawDecisions.caseNumber, d.case_number),
                        eq(caseLawDecisions.language, d.language),
                      )
                    : eq(caseLawDecisions.sourceDocumentId, sourceDocumentId),
                ),
              )
              .limit(1),
        );
        decisionId = existing.at(0)?.id;
      }
      if (!decisionId) {
        panic(
          `Could not resolve decision id for ${adapterKey} ${d.case_number} ${d.language}`,
        );
      }

      if (adapterKey === FIXTURE_SOURCE_KEYS.SYNTHETIC_CZ) {
        const stored = await readSyntheticSeedDecision(rootDb, decisionId);
        if (stored !== null) {
          syntheticCzech.push(stored);
        }
      }

      // Search-index projection is non-essential for the public read path
      // (decisions are read from `case_law_decisions`, not the search table).
      // A failure here (e.g. local schema drift in `case_law_search_documents`)
      // must not abort the loop and leave the remaining decisions unseeded.
      const indexed = (
        await Result.tryPromise(
          async () => await indexDecision(decisionId, ingestionDb),
        )
      ).andThen((indexResult) => indexResult);
      if (Result.isError(indexed)) {
        const indexError = indexed.error;
        logErrorOutput(
          "warn",
          `  search-index skipped for ${adapterKey} ${d.case_number} (${d.language}):`,
          indexError,
        );
      }

      if (result.length > 0) {
        inserted++;
      }
    }

    totalDecisions += decisions.length;
    totalInserted += inserted;
    console.log(
      `  ${adapterKey.padEnd(12)} ${inserted}/${decisions.length} inserted (${existingSource ? "reused source" : "created source"})`,
    );
  }

  console.log(
    `\nDecisions: ${totalInserted} inserted, ${totalDecisions - totalInserted} skipped.`,
  );

  // The fixtures carry null slugs (the prod snapshots predate slug-at-ingest),
  // but the public reader resolves decisions by slug
  // (`/case/decisions/by-slug/:slug`). Without a slug the preview's "open"
  // 404s. Assign slugs with the same helper the ingestion pipeline and the
  // backfill CLI use; idempotent, so re-runs repair any null-slug rows.
  const slugResult = await backfillCaseLawSlugs(ingestionDb);
  console.log(
    `Slugs: ${slugResult.written} assigned, ${slugResult.failed} failed.`,
  );

  // The provision state backfill gets a dedicated session, as the scheduler
  // gives it.
  const linked = await withLongRunningConnection(
    {
      statementTimeout: PROVISION_BACKFILL_STATEMENT_TIMEOUT_MS,
      lockTimeout: PROVISION_BACKFILL_LOCK_TIMEOUT_MS,
      signal: new AbortController().signal,
    },
    async (handle) =>
      await seedSyntheticProvisionLinks({
        rootDb,
        backfill: reservedBackfillSession(handle),
        decisions: syntheticCzech,
      }),
  );
  console.log(
    `Provision links: ${linked.citations} citations in ${linked.decisions} synthetic decisions.`,
  );

  console.log("Done. Case law data seeded successfully.");
};

export async function seedCaseLaw(profile: CaseLawSeedProfile = "development") {
  requireLocalDevOpen("Seeding");

  // The dev seed route runs this inside the API process, so the lane is
  // released here rather than left to the process exit.
  const lane = await enterCaseLawMaintenanceLane();
  try {
    await seedFixtures({ handles: lane, profile });
  } finally {
    await lane.release();
  }
}

if (import.meta.main) {
  seedCaseLaw()
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      printError("Seed failed:", error);
      process.exit(1);
    });
}
