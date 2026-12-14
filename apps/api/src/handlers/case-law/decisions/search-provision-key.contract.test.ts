import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexJurisdictionServing,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import { searchCorpusIndexDecisions } from "@/api/handlers/case-law/decisions/search";
import { citationKeyOf } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { readUsProvisionFilter } from "@/api/lib/case-law/us-provision-filter";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import { corpusIndexReadTarget } from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { corpusIndexId } from "@/api/lib/legal-search/index-naming";
import { isSearchIndexUnavailableBody } from "@/api/lib/legal-search/search-index-unavailable";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createEngineIndex,
  ingestUsCopies,
  US_COMMON_WORD,
  US_INDEX_GROUP,
  US_JURISDICTION,
  US_MANIFEST,
  usCopyOf,
  usIndexConfig,
} from "@/api/tests/helpers/us-index-engine";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * A search narrowed to a United States provision, end to end: documents from
 * the real builder in an engine index under the group's real mapping, their
 * applied copies in Postgres, and the search handler between them.
 *
 * Opt-in like the other engine suites: set STELLA_RUN_CORPUS_ENGINE_TESTS=true
 * with the engine the manifest pins. The suite creates and deletes its own
 * index; Postgres is PGlite.
 */
const runEngineTests = process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] === "true";

const GENERATION = US_MANIFEST.generation;
/** Another generation the country's pointer can move to. */
const NEXT_MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v11;
const INDEX_ID = `${GENERATION}_provision_${createSafeId<"corpusIndexProjectionIntent">().replaceAll("-", "")}`;
const PHYSICAL_INDEX_ID = corpusIndexId(GENERATION, US_JURISDICTION);
const ENGINE_TIMEOUT_MS = 120_000;
const FINGERPRINT = "a".repeat(64);
const engine = getCorpusIndexClient(US_MANIFEST.cluster);
const sourceId = createSafeId<"caseLawSource">();

const copyCiting = (cites: string | null) =>
  usCopyOf({ decisionDate: null, word: "lease", cites });

/** Every decision holds the searched word; only what they cite differs. */
const COPIES = {
  paragraph: copyCiting("42 U.S.C. § 2000e-2(a)(1)"),
  siblingParagraph: copyCiting("42 U.S.C. § 2000e-2(b)"),
  baseSection: copyCiting("42 U.S.C. § 2000e"),
  longerSection: copyCiting("42 U.S.C. § 2000e-20"),
  otherTitle: copyCiting("4 U.S.C. § 2000e-2(a)(1)"),
  none: copyCiting(null),
  // Refreshed: the text served now cites the provision, or no longer does.
  citesNow: { ...copyCiting("29 U.S.C. § 794(a)"), epoch: 2n },
  citedBefore: { ...copyCiting(null), epoch: 2n },
} as const;

/** The replaced copies the engine still holds beside the applied ones. */
const REPLACED_COPIES = [
  usCopyOf({
    decisionDate: null,
    word: "lease",
    documentId: COPIES.citesNow.documentId,
  }),
  usCopyOf({
    decisionDate: null,
    word: "lease",
    documentId: COPIES.citedBefore.documentId,
    cites: "29 U.S.C. § 794(a)",
  }),
];

type CopyName = keyof typeof COPIES;

const COPY_NAMES = Object.keys(COPIES).filter(
  (name): name is CopyName => name in COPIES,
);

const docketOf = (name: CopyName): string =>
  `No. 21-${String(100 + COPY_NAMES.indexOf(name))}`;

let client: PGlite;
let caseLawDb: CaseLawPublicReadDb;

type SearchOptions = {
  provision: string;
  query?: string;
  strict?: boolean;
};

const answer = async ({
  provision,
  query = US_COMMON_WORD,
  strict = false,
}: SearchOptions) => {
  const filter = readUsProvisionFilter(provision);
  if (filter.type === "refused") {
    return panic(filter.reason);
  }
  const groups = new Set([US_INDEX_GROUP]);
  const resolution = corpusIndexReadTarget({
    manifest: US_MANIFEST,
    jurisdiction: US_JURISDICTION,
    attestedGroups: groups,
    enrolledGroups: groups,
  });
  if (resolution.type !== "ready") {
    return panic("Expected the group to be ready");
  }
  return await searchCorpusIndexDecisions({
    body: {
      country: US_JURISDICTION,
      query,
      strict,
      limit: 10,
      facets: ["language"],
      provisionKey: filter.key,
    },
    caseLawDb,
    observer: "unobserved",
    dependencies: {
      configuredVariant: "off",
      loadCourtWeights: async () => courtWeightMapFromSeed(),
      readSourceRegistry: async () =>
        Result.ok({ excludedSourceIds: [], nameById: new Map() }),
      readServingTarget: async () =>
        Result.ok({
          ...resolution.target,
          route: { ...resolution.target.route, indexId: INDEX_ID },
          manifest: US_MANIFEST,
          serving: {
            family: "case_law",
            generation: GENERATION,
            cluster: US_MANIFEST.cluster,
          },
        }),
    },
  });
};

const search = async (options: SearchOptions) => {
  const result = await answer(options);
  if (!("hits" in result)) {
    return panic(`Expected a search page: ${JSON.stringify(result)}`);
  }
  return {
    names: result.hits
      .map(
        ({ decisionId }) =>
          COPY_NAMES.find((name) => COPIES[name].documentId === decisionId) ??
          panic("A hit is no copy of this suite"),
      )
      .toSorted(),
    total: result.total,
    facets: result.facets,
    warnings: result.warnings,
  };
};

describe.skipIf(!runEngineTests)(
  "a search narrowed to a United States provision",
  () => {
    // timeout: builds the PGlite schema, then creates and fills the index.
    beforeAll(async () => {
      client = await createTestPglite();
      const db = drizzle({ client });
      const readDb = async <T>(
        fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
      ) =>
        await withPublicLawReaderRole(db, async (roleTx) => {
          const adaptedTx = {
            select: roleTx.select.bind(roleTx),
            query: roleTx.query,
            execute: async (
              statement: Parameters<typeof roleTx.execute>[0],
            ) => {
              const executed = await roleTx.execute(statement);
              return Object.assign(executed.rows, { rows: executed.rows });
            },
          };
          return await fn(asTestRaw<CaseLawPublicReadTransaction>(adaptedTx));
        });
      caseLawDb = asTestRaw<CaseLawPublicReadDb>(readDb);
      await client.exec(
        "CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)",
      );

      await createEngineIndex(usIndexConfig(INDEX_ID));
      await ingestUsCopies(INDEX_ID, REPLACED_COPIES);
      const documents = await ingestUsCopies(INDEX_ID, Object.values(COPIES));

      await db
        .insert(caseLawSources)
        .values([
          caseLawSourceRow({ adapterKey: "open", id: sourceId, name: "open" }),
        ]);
      await db.insert(caseLawDecisions).values(
        COPY_NAMES.map((name) => ({
          id: COPIES[name].documentId,
          sourceId,
          caseNumber: docketOf(name),
          citationKey: citationKeyOf(docketOf(name), US_JURISDICTION),
          court: COPIES[name].court.canonicalName,
          courtId: COPIES[name].court.id,
          country: US_JURISDICTION,
          language: "en",
          contentHash: FINGERPRINT,
        })),
      );
      await db.insert(corpusIndexGenerations).values({
        family: "case_law",
        generation: GENERATION,
        cluster: US_MANIFEST.cluster,
        manifestDigest: corpusIndexManifestDigest(US_MANIFEST),
        status: "building",
      });
      const appliedAt = new Date("2026-11-01T00:00:00.000Z");
      await db.insert(corpusIndexProjectionIntents).values(
        Object.values(COPIES).map((copy) => ({
          id: copy.revision,
          family: "case_law" as const,
          generation: GENERATION,
          entityId: copy.documentId,
          epoch: copy.epoch,
          fingerprint: FINGERPRINT,
          indexId: PHYSICAL_INDEX_ID,
          appendStartedAt: appliedAt,
          appendCommittedAt: appliedAt,
          expectedDocumentCount: documents.filter(
            ({ document_id }) => document_id === copy.documentId,
          ).length,
          appliedAt,
          status: "applied" as const,
        })),
      );
      await db.insert(corpusIndexProjectionStates).values(
        Object.values(COPIES).map((copy) => ({
          family: "case_law" as const,
          generation: GENERATION,
          entityId: copy.documentId,
          desiredAction: "upsert" as const,
          desiredEpoch: copy.epoch,
          desiredFingerprint: FINGERPRINT,
          desiredIndexId: PHYSICAL_INDEX_ID,
          appliedAction: "upsert" as const,
          appliedEpoch: copy.epoch,
          appliedRevision: copy.revision,
          appliedFingerprint: FINGERPRINT,
          appliedIndexId: PHYSICAL_INDEX_ID,
          appliedAt,
        })),
      );
      resetPublicCaseLawConfigForTesting(caseLawDb);
    }, ENGINE_TIMEOUT_MS);

    // timeout: deletes the index the engine holds.
    afterAll(async () => {
      const deleted = await engine.deleteIndex(INDEX_ID, "unobserved");
      await client.close();
      if (deleted.isErr()) {
        throw deleted.error;
      }
    }, ENGINE_TIMEOUT_MS);

    const ANSWERS: readonly [string, readonly CopyName[]][] = [
      ["42 U.S.C. § 2000e-2", ["paragraph", "siblingParagraph"]],
      ["42 U.S.C. § 2000e-2(a)", ["paragraph"]],
      ["42 U.S.C. § 2000e-2(a)(1)", ["paragraph"]],
      ["42 U.S.C. § 2000e-2(a)(2)", []],
      ["42 U.S.C. § 2000e-2(A)", []],
      ["42 U.S.C. § 2000e", ["baseSection"]],
      ["4 U.S.C. § 2000e-2", ["otherTitle"]],
    ];

    for (const strict of [true, false]) {
      // timeout: one search is real engine round trips plus PGlite reads.
      test.each(ANSWERS)(
        `%s answers the decisions citing it (${strict ? "every word required" : "ranked"})`,
        async (provision, expected) => {
          const page = await search({ provision, strict });
          expect(page.names).toEqual([...expected]);
          // What describes the page counts the same decisions as the page.
          expect(page.total).toMatchObject({ count: expected.length });
          expect(page.facets?.language.map(({ count }) => count)).toEqual(
            expected.length === 0 ? [] : [expected.length],
          );
        },
        ENGINE_TIMEOUT_MS,
      );
    }

    // Alone, a docket is answered by its decision; among other words, its
    // decision is pinned above their results.
    // timeout: as above.
    test.each(["", ` ${US_COMMON_WORD}`])(
      "a decision named by its docket is shown only where it cites the provision: No. 21-100%s",
      async (words) => {
        const named = async (name: CopyName) =>
          (
            await search({
              provision: "42 U.S.C. § 2000e-2(a)(1)",
              query: `${docketOf(name)}${words}`,
            })
          ).names;
        expect(await named("paragraph")).toEqual(["paragraph"]);
        expect(await named("none")).not.toContain("none");
      },
      ENGINE_TIMEOUT_MS,
    );

    // timeout: as above.
    test.each(["", ` ${US_COMMON_WORD}`])(
      "a named decision is judged by its applied copy, not a replaced one: No. 21-106%s",
      async (words) => {
        const named = async (name: CopyName) =>
          (
            await search({
              provision: "29 U.S.C. § 794",
              query: `${docketOf(name)}${words}`,
            })
          ).names;
        expect(await named("citesNow")).toEqual(["citesNow"]);
        expect(await named("citedBefore")).not.toContain("citedBefore");
      },
      ENGINE_TIMEOUT_MS,
    );

    // timeout: as above.
    test.each(["", ` ${US_COMMON_WORD}`])(
      "a named decision whose country moved to another index is retried, not reported absent: No. 21-106%s",
      async (words) => {
        const db = drizzle({ client });
        const ask = async () =>
          await answer({
            provision: "29 U.S.C. § 794",
            query: `${docketOf("citesNow")}${words}`,
          });
        await db
          .insert(corpusIndexGenerations)
          .values({
            family: "case_law",
            generation: NEXT_MANIFEST.generation,
            cluster: NEXT_MANIFEST.cluster,
            manifestDigest: corpusIndexManifestDigest(NEXT_MANIFEST),
            status: "building",
          })
          .onConflictDoNothing();
        await db.insert(corpusIndexJurisdictionServing).values({
          family: "case_law",
          jurisdiction: US_JURISDICTION,
          generation: NEXT_MANIFEST.generation,
          fromGeneration: GENERATION,
        });
        const moved = await ask();
        await db
          .delete(corpusIndexJurisdictionServing)
          .where(
            eq(corpusIndexJurisdictionServing.jurisdiction, US_JURISDICTION),
          );
        expect(isSearchIndexUnavailableBody(moved)).toBe(true);
        expect(isSearchIndexUnavailableBody(await ask())).toBe(false);
      },
      ENGINE_TIMEOUT_MS,
    );

    // timeout: as above.
    test(
      "an empty page names the provision as the filter to drop",
      async () => {
        const { warnings } = await search({
          provision: "42 U.S.C. § 2000e-2(a)(2)",
        });
        expect(JSON.stringify(warnings)).toContain("provision");
      },
      ENGINE_TIMEOUT_MS,
    );
  },
);
