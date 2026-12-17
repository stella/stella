import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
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
  // The base section's number in a title whose list has no dashed 2000e-2.
  otherTitle: copyCiting("4 U.S.C. § 2000e(a)(1)"),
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
  /** Null for a search of the words alone. */
  provision: string | null;
  query?: string;
  strict?: boolean;
  /** The database as this search reads it. */
  readDb?: CaseLawPublicReadDb;
  /** What serves a country that no pointer names an index for. */
  defaultGeneration?: typeof GENERATION | typeof NEXT_MANIFEST.generation;
  onTargetRead?: () => void;
};

const answer = async ({
  provision,
  query = US_COMMON_WORD,
  strict = false,
  readDb = caseLawDb,
  defaultGeneration = GENERATION,
  onTargetRead,
}: SearchOptions) => {
  const filter = provision === null ? null : readUsProvisionFilter(provision);
  if (filter?.type === "refused") {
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
      ...(filter === null ? {} : { provisionKey: filter.key }),
    },
    caseLawDb: readDb,
    observer: "unobserved",
    dependencies: {
      configuredVariant: "off",
      loadCourtWeights: async () => courtWeightMapFromSeed(),
      readSourceRegistry: async () =>
        Result.ok({ excludedSourceIds: [], nameById: new Map() }),
      readServingTarget: async () => {
        onTargetRead?.();
        const pointers = await readDb(
          async (tx) =>
            await tx
              .select({ generation: corpusIndexJurisdictionServing.generation })
              .from(corpusIndexJurisdictionServing),
        );
        return Result.ok({
          ...resolution.target,
          route: { ...resolution.target.route, indexId: INDEX_ID },
          manifest: US_MANIFEST,
          serving: {
            family: "case_law",
            generation: pointers.at(0)?.generation ?? defaultGeneration,
            cluster: US_MANIFEST.cluster,
          },
        });
      },
    },
  });
};

const pointCountryTo = async (
  generation: typeof GENERATION | typeof NEXT_MANIFEST.generation,
) => {
  const db = drizzle({ client });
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
    generation,
    fromGeneration:
      generation === GENERATION ? NEXT_MANIFEST.generation : GENERATION,
  });
};

const removePointer = async () => {
  await drizzle({ client })
    .delete(corpusIndexJurisdictionServing)
    .where(eq(corpusIndexJurisdictionServing.jurisdiction, US_JURISDICTION));
};

/** Moves the country to a generation that holds none of its decisions. */
const moveCountry = async () => {
  await pointCountryTo(NEXT_MANIFEST.generation);
};

const ERASED = {
  desiredAction: "erase",
  desiredFingerprint: null,
  desiredIndexId: null,
} as const;
const HELD = {
  desiredAction: "upsert",
  desiredFingerprint: FINGERPRINT,
  desiredIndexId: PHYSICAL_INDEX_ID,
} as const;

/** Whether the index is to hold `paragraph`, as its queued intent says. */
const wantCopyOfParagraph = async (desired: typeof ERASED | typeof HELD) => {
  await drizzle({ client })
    .update(corpusIndexProjectionStates)
    .set(desired)
    .where(
      eq(corpusIndexProjectionStates.entityId, COPIES.paragraph.documentId),
    );
};

/** The copy a refresh of `paragraph` applies; the index answered from the other. */
const REFRESHED = {
  revision: createSafeId<"corpusIndexProjectionIntent">(),
  epoch: COPIES.paragraph.epoch + 1n,
};

const applyCopyOfParagraph = async ({ revision, epoch }: typeof REFRESHED) => {
  await drizzle({ client })
    .update(corpusIndexProjectionStates)
    .set({
      desiredEpoch: epoch,
      appliedEpoch: epoch,
      appliedRevision: revision,
    })
    .where(
      eq(corpusIndexProjectionStates.entityId, COPIES.paragraph.documentId),
    );
};

type Change = {
  /** What stands before a search, where it is not the suite's own state. */
  prepare?: () => Promise<void>;
  apply: () => Promise<void>;
  revert: () => Promise<void>;
  defaultGeneration: NonNullable<SearchOptions["defaultGeneration"]>;
  /**
   * What becomes of the copy the index answered from. One to be `erased` is
   * the applied copy until then, and shown by a page that named it before.
   */
  copy: "served_elsewhere" | "erased" | "replaced";
};

/** What changes under a search, and how it is put back. */
const CHANGES = {
  "its country moves to another index": {
    apply: moveCountry,
    revert: removePointer,
    defaultGeneration: GENERATION,
    copy: "served_elsewhere",
  },
  "its country returns to the default index and leaves this one": {
    prepare: async () => await pointCountryTo(GENERATION),
    apply: async () => {
      await removePointer();
      await wantCopyOfParagraph(ERASED);
    },
    revert: async () => {
      await pointCountryTo(GENERATION);
      await wantCopyOfParagraph(HELD);
    },
    defaultGeneration: NEXT_MANIFEST.generation,
    copy: "erased",
  },
  "it is refreshed": {
    apply: async () => await applyCopyOfParagraph(REFRESHED),
    revert: async () => await applyCopyOfParagraph(COPIES.paragraph),
    defaultGeneration: GENERATION,
    copy: "replaced",
  },
} as const satisfies Record<string, Change>;

const CHANGE_NAMES = Object.keys(CHANGES).filter(
  (name): name is keyof typeof CHANGES => name in CHANGES,
);

type ReadProbe = { reads: number; pageReadAt: number | null };

/** The database with `change` applied right before its read number `at`. */
const changingBefore = (
  at: number,
  change: () => Promise<void>,
): { readDb: CaseLawPublicReadDb; probe: ReadProbe } => {
  const probe: ReadProbe = { reads: 0, pageReadAt: null };
  const readDb = async <T>(
    fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
  ) => {
    const index = probe.reads;
    probe.reads += 1;
    if (index === at) {
      await change();
    }
    const rows = await caseLawDb(fn);
    // Only the page's own rows say whether their text is shown.
    if (Bun.inspect(rows, { depth: 6 }).includes("textShown")) {
      probe.pageReadAt ??= index;
    }
    return rows;
  };
  return { readDb: asTestRaw<CaseLawPublicReadDb>(readDb), probe };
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
      await db.insert(corpusIndexProjectionIntents).values({
        id: REFRESHED.revision,
        family: "case_law",
        generation: GENERATION,
        entityId: COPIES.paragraph.documentId,
        epoch: REFRESHED.epoch,
        fingerprint: FINGERPRINT,
        indexId: PHYSICAL_INDEX_ID,
        appendStartedAt: appliedAt,
        appendCommittedAt: appliedAt,
        expectedDocumentCount: 1,
        appliedAt,
        status: "applied",
      });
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

    afterEach(removePointer);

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
      ["4 U.S.C. § 2000e", ["otherTitle"]],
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
        const ask = async (readDb = caseLawDb) =>
          await answer({
            provision: "29 U.S.C. § 794",
            query: `${docketOf("citesNow")}${words}`,
            readDb,
          });
        // Right after the search read its target.
        const moved = await ask(changingBefore(1, moveCountry).readDb);
        expect(isSearchIndexUnavailableBody(moved)).toBe(true);
        await removePointer();
        expect(isSearchIndexUnavailableBody(await ask())).toBe(false);
      },
      ENGINE_TIMEOUT_MS,
    );

    const KEYED = "42 U.S.C. § 2000e-2(a)(1)";
    const CHANGING = [
      { query: docketOf("paragraph"), provision: KEYED },
      {
        query: `${docketOf("paragraph")} ${US_COMMON_WORD}`,
        provision: KEYED,
      },
      { query: US_COMMON_WORD, provision: KEYED },
      { query: US_COMMON_WORD, provision: null },
    ].flatMap((asked) =>
      CHANGE_NAMES
        // Without a key any applied copy of a decision answers for it.
        .filter(
          (change) =>
            asked.provision !== null || CHANGES[change].copy !== "replaced",
        )
        .map((change) => ({ ...asked, change })),
    );

    // timeout: one search per database read of a search.
    test.each(CHANGING)(
      "a decision is shown only in the copy the search found: $query, $provision, when $change",
      async ({ query, provision, change }) => {
        const { prepare, apply, revert, defaultGeneration, copy }: Change =
          CHANGES[change];
        await prepare?.();
        const ask = async (at: number) => {
          const { readDb, probe } = changingBefore(at, apply);
          const result = await answer({
            provision,
            query,
            readDb,
            defaultGeneration,
          });
          if (at < probe.reads) {
            await revert();
          }
          return { result, probe };
        };
        const { result: undisturbed, probe } = await ask(
          Number.POSITIVE_INFINITY,
        );
        const pageReadAt = probe.pageReadAt ?? panic("No page row was read");
        const shows = (result: typeof undisturbed): boolean =>
          "hits" in result &&
          result.hits.some(
            ({ decisionId }) => decisionId === COPIES.paragraph.documentId,
          );
        expect(shows(undisturbed)).toBe(true);
        // Read 0 is of the target: a change before it precedes the search.
        for (let at = 1; at <= pageReadAt; at += 1) {
          const { result } = await ask(at);
          const unavailable = isSearchIndexUnavailableBody(result);
          switch (copy) {
            case "served_elsewhere":
              expect([at, shows(result), unavailable]).toEqual([
                at,
                false,
                true,
              ]);
              break;
            case "erased":
              // Shown or retried, never left out in silence.
              expect([at, shows(result) || unavailable]).toEqual([at, true]);
              break;
            case "replaced":
              expect([at, shows(result)]).toEqual([at, false]);
              if (at === pageReadAt) {
                expect(unavailable).toBe(true);
              }
              break;
            default:
              copy satisfies never;
              panic(`Unhandled change: ${String(copy)}`);
          }
        }
      },
      ENGINE_TIMEOUT_MS,
    );

    // timeout: as above.
    test.each([KEYED, "42 U.S.C. § 2000e-2(a)(2)", null])(
      "a page that lost no decision reads its target once: %s",
      async (provision) => {
        let reads = 0;
        const result = await answer({
          provision,
          onTargetRead: () => {
            reads += 1;
          },
        });
        expect(isSearchIndexUnavailableBody(result)).toBe(false);
        expect(reads).toBe(1);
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
