import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, getColumns, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";

import { DECISION_JUDGE_ROLE } from "@stll/case-law-ingestion-core/judges-consts";
import {
  RTF_RESIDUE_RULE_ID,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  sharedTextRuleEpoch,
  sharedTextRuleVersion,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { defaultConfig } from "@stll/db-load-gate/health";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawBulkLoadExceptions,
  caseLawBulkLoadShards,
  type CaseLawBulkLoadWrites,
  caseLawCitations,
  caseLawCorpusPackRefs,
  caseLawCorpusUploadIntents,
  caseLawDecisionAliases,
  caseLawDecisionAnchorRedirects,
  caseLawDecisionIdentifiers,
  caseLawDecisionJudges,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawJudges,
  caseLawSources,
  corpusIndexGenerationRouteModes,
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  relations,
} from "@/api/db/schema";
import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import {
  citationRow,
  clusterRow,
  courtListenerRecord,
  courtRow,
  docketRow,
  opinionRow,
} from "@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records";
import { prepareBulkChunk } from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import {
  type BulkLoadRunOptions,
  type BulkLoadWriteDoor,
  runBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/runner";
import {
  TEST_EXTRACT,
  TEST_OUTPUT_PREFIX,
  TEST_PART,
  writeTestPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/test-transform-output";
import { planCourtListenerBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/courtlistener";
import { judgeNameKey } from "@/api/handlers/case-law/judges/judge-name";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { setCorpusIndexRouteModeTx } from "@/api/lib/legal-search/corpus-index-projected-generations";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { CorpusPackError } from "@/api/lib/legal-search/corpus-pack";
import { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * What a replacement must prove: a stored decision whose record says
 * something else becomes what an insert of that record would store, under
 * its own id and slug, with what others hold on to (citations into it,
 * anchors, identifiers they declared) still pointing at it; a decision that
 * already says the same is not written at all; one that is held, or not
 * stored, is left alone and named; a run stopped anywhere resumes; a second
 * run finds nothing to do; and a dry run counts exactly what a run then does
 * and writes nothing.
 */

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000e01",
);
const OTHER_SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000e02",
);

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let store: FakeS3;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
  scopedDb = transactionScopedDb(db);
  store = startFakeS3();
});

afterAll(async () => {
  store.stop();
  await client.close();
});

const clear = async () => {
  await db.delete(corpusIndexProjectionStates).where(sql`true`);
  await db.delete(corpusIndexGenerationRouteModes).where(sql`true`);
  await db.delete(corpusIndexGenerations).where(sql`true`);
  await db.delete(caseLawCitations).where(sql`true`);
  await db.delete(caseLawBulkLoadExceptions).where(sql`true`);
  await db.delete(caseLawBulkLoadShards).where(sql`true`);
  await db.delete(caseLawCorpusUploadIntents).where(sql`true`);
  await db.delete(caseLawCorpusPackRefs).where(sql`true`);
  await db.delete(caseLawDecisionAliases).where(sql`true`);
  await db.delete(caseLawDecisionAnchorRedirects).where(sql`true`);
  await db.delete(caseLawDecisionIdentifiers).where(sql`true`);
  await db.delete(caseLawDecisionSourceIdentities).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawJudges).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.insert(caseLawSources).values([
    {
      id: SOURCE_ID,
      adapterKey: courtListenerImport.key,
      name: "CourtListener",
    },
    { id: OTHER_SOURCE_ID, adapterKey: "test-other", name: "Other" },
  ]);
  await db.insert(caseLawJudges).values(
    ROSTERS.map(({ court, name, id }) => ({
      id,
      country: courtListenerImport.country,
      court: COURTS[court].full_name,
      fullName: name,
      nameKey: judgeNameKey(name),
    })),
  );
};

beforeEach(clear);

/** What a test publisher says of one decision. */
type Stated = {
  paragraphs: readonly string[];
  /** The same words under another document structure. */
  quoted: boolean;
  caseName: string;
  docketNumber: string;
  /** The page its reporter citation starts at. */
  page: number;
  /** Empty where the publisher names no author. */
  author: string;
  /** Who wrote each dissent, in order. */
  dissenters: readonly string[];
  court: "scotus" | "ca9";
  /** The bulk data snapshot the record was read from. */
  snapshot: string;
};

const stated = (n: number, overrides: Partial<Stated> = {}): Stated => ({
  paragraphs: [
    `The petition in matter ${n} is granted.`,
    `The judgment below in matter ${n} is vacated.`,
  ],
  quoted: false,
  caseName: `Petitioner ${n} v. Warden`,
  docketNumber: `No. 91-${1000 + n}`,
  page: 100 + n,
  author: "White",
  dissenters: [],
  court: "scotus",
  snapshot: "2026-06-30",
  ...overrides,
});

const clusterId = (n: number) => String(7_100_000 + n);

const COURTS = {
  scotus: courtRow(),
  ca9: courtRow({
    id: "ca9",
    short_name: "Ninth Circuit",
    full_name: "Court of Appeals for the Ninth Circuit",
    citation_string: "9th Cir.",
  }),
} as const satisfies Record<Stated["court"], ReturnType<typeof courtRow>>;

/** One name sits on both courts as two people, the other on one court only. */
const ROSTERS = [
  {
    court: "scotus",
    name: "White",
    id: toSafeId<"caseLawJudge">("0198e331-e578-7000-8000-000000000f01"),
  },
  {
    court: "scotus",
    name: "Souter",
    id: toSafeId<"caseLawJudge">("0198e331-e578-7000-8000-000000000f02"),
  },
  {
    court: "ca9",
    name: "White",
    id: toSafeId<"caseLawJudge">("0198e331-e578-7000-8000-000000000f03"),
  },
] as const satisfies readonly {
  court: Stated["court"];
  name: string;
  id: string;
}[];

const rosterIdOf = (court: Stated["court"], name: string) =>
  ROSTERS.find((judge) => judge.court === court && judge.name === name)?.id ??
  null;

const recordOf = (
  n: number,
  {
    paragraphs,
    quoted,
    caseName,
    docketNumber,
    page,
    author,
    dissenters,
    court,
    snapshot,
  }: Stated,
) => {
  const record = courtListenerRecord({
    court: COURTS[court],
    cluster: clusterRow({
      id: clusterId(n),
      docket_id: String(7_200_000 + n),
      case_name: caseName,
    }),
    docket: docketRow({
      id: String(7_200_000 + n),
      court_id: court,
      docket_number: docketNumber,
    }),
    opinions: [
      opinionRow({
        id: String(7_300_000 + n),
        cluster_id: clusterId(n),
        author_str: author,
        xml_harvard: `<opinion type="majority">\n${paragraphs
          .map((text, index) =>
            quoted
              ? `<blockquote id="b${index}">${text}</blockquote>`
              : `<p id="b${index}">${text}</p>`,
          )
          .join("\n")}\n</opinion>`,
      }),
      ...dissenters.map((dissenter, index) =>
        opinionRow({
          id: String(7_500_000 + 10 * n + index),
          cluster_id: clusterId(n),
          type: "040dissent",
          author_str: dissenter,
          xml_harvard: `<opinion type="dissent">\n<p id="d${index}">I would deny the petition in matter ${n}, as ${dissenter} explains.</p>\n</opinion>`,
        }),
      ),
    ],
    citations: [
      citationRow({
        id: String(7_400_000 + n),
        cluster_id: clusterId(n),
        page: String(page),
      }),
    ],
  });
  return { ...record, provenance: { ...record.provenance, snapshot } };
};

/** Decision numbers with what the publisher says of each. */
type Corpus = ReadonlyMap<number, Stated>;

const corpusOf = (numbers: readonly number[]): Corpus =>
  new Map(numbers.map((n) => [n, stated(n)]));

type PlannedDecision = Awaited<
  ReturnType<typeof planCourtListenerBulkDecision>
>;

/** A transform run over a corpus, in shards of three. */
const transform = async (
  corpus: Corpus,
  runId: string,
  asTransformed: (planned: PlannedDecision) => PlannedDecision = (planned) =>
    planned,
) => {
  const planned = await Promise.all(
    [...corpus].map(async ([n, says]) =>
      asTransformed(
        await planCourtListenerBulkDecision({
          sourceId: SOURCE_ID,
          record: recordOf(n, says),
        }),
      ),
    ),
  );
  expect(planned.map(({ type }) => type)).toEqual(
    planned.map(() => "admitted"),
  );
  const shards = Array.from(
    { length: Math.ceil(planned.length / 3) },
    (_, index) => planned.slice(index * 3, index * 3 + 3),
  );
  return await writeTestPart({ shards, runId, claim: { runId } });
};

type Part = Awaited<ReturnType<typeof transform>>;

const opened: BulkLoadWriteDoor = async (work) => ({
  type: "ran",
  value: await work(scopedDb, new AbortController().signal, {
    foldPopulation: async () =>
      await Promise.resolve({
        outcome: "done",
        deltas: 0,
        calendarDeltas: 0,
        steps: 1,
      }),
  }),
});

const load = async (
  part: Part,
  writes: CaseLawBulkLoadWrites,
  overrides: Partial<BulkLoadRunOptions> = {},
) => {
  let now = 1_000_000;
  return await runBulkLoadPart({
    objects: part.store,
    tagLoaded: async () => await Promise.resolve("tagged"),
    readExtractManifest: part.readExtractManifest,
    outputBucket: "fixture-output",
    outputPrefix: TEST_OUTPUT_PREFIX,
    extract: TEST_EXTRACT,
    part: TEST_PART,
    sourceId: SOURCE_ID,
    adapterKey: courtListenerImport.key,
    jurisdiction: courtListenerImport.country,
    mode: "canonical",
    writes,
    read: scopedDb,
    write: opened,
    putPacks: putCorpusPacks,
    prepare: prepareBulkChunk,
    readFreeStorage: async () =>
      await Promise.resolve({ type: "available", freeBytes: 10 ** 15 }),
    governor: {
      readVerdict: async () =>
        await Promise.resolve({ kind: "normal", signals: [] }),
      config: { ...defaultConfig, busyWindows: [], maxHeldMs: 10 * 60_000 },
      clock: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds;
        await Promise.resolve();
      },
    },
    chunking: { initial: 2, floor: 1, attempts: 2, leaseBudgetMs: 60_000 },
    dryRun: false,
    log: () => undefined,
    ...overrides,
  });
};

const loadedSummary = (outcome: Awaited<ReturnType<typeof load>>) =>
  outcome.type === "loaded"
    ? {
        inserted: outcome.summary.inserted,
        replaced: outcome.summary.replaced,
        unchanged: outcome.summary.unchanged,
        excepted: outcome.summary.excepted,
      }
    : outcome;

const insertAll = async (corpus: Corpus, runId = "run-insert") => {
  expect(
    loadedSummary(await load(await transform(corpus, runId), "insert")),
  ).toEqual({
    inserted: corpus.size,
    replaced: 0,
    unchanged: 0,
    excepted: 0,
  });
};

const survey = async (part: Part) => {
  const outcome = await load(part, "replace", { dryRun: true });
  return outcome.type === "surveyed" ? outcome.survey : outcome;
};

const rowsByDocument = async () =>
  new Map(
    (
      await db
        .select({
          ...getColumns(caseLawDecisions),
          // The transaction that wrote the row last: any write moves it.
          writtenBy: sql<string>`${sql.identifier("case_law_decisions")}.xmin::text`,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, SOURCE_ID))
    ).map((row) => [row.sourceDocumentId, row]),
  );

const rowOf = async (n: number) =>
  (await rowsByDocument()).get(clusterId(n)) ?? expect.unreachable();

const exceptionKinds = async () =>
  new Map(
    (
      await db
        .select({
          sourceDocumentId: caseLawBulkLoadExceptions.sourceDocumentId,
          kind: caseLawBulkLoadExceptions.kind,
        })
        .from(caseLawBulkLoadExceptions)
    ).map(({ sourceDocumentId, kind }) => [sourceDocumentId, kind]),
  );

const activeReservations = async () =>
  await db.$count(
    caseLawCorpusUploadIntents,
    eq(
      caseLawCorpusUploadIntents.status,
      CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
    ),
  );

/** The payload an address holds in the store, decompressed, as a reader finds it. */
const payloadAt = (address: string | null): string => {
  const location = parseCorpusLocation(address ?? expect.unreachable());
  if (location.type !== "packed") {
    return expect.unreachable();
  }
  const { packKey, offset, length, sha256 } = location;
  const [, pack] =
    [...store.objects].find(([id]) => id.endsWith(`/${packKey}`)) ??
    expect.unreachable();
  const bytes = pack.bytes.slice(offset, offset + length);
  expect(sha256Hex(bytes)).toBe(sha256);
  return new TextDecoder().decode(Bun.zstdDecompressSync(bytes));
};

const byContent = (left: unknown, right: unknown) =>
  JSON.stringify(left) < JSON.stringify(right) ? -1 : 1;

/**
 * Everything a decision stores that an insert and a replacement of the same
 * record must agree on, its files read back from the store: not its identity,
 * when it was written, nor the pack addresses of one upload.
 */
const contentByDocument = async () => {
  const rows = [...(await rowsByDocument()).values()];
  const ids = rows.map(({ id }) => id);
  const identifiers = await db
    .select({
      decisionId: caseLawDecisionIdentifiers.decisionId,
      type: caseLawDecisionIdentifiers.type,
      value: caseLawDecisionIdentifiers.value,
      normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
      independentClaims: caseLawDecisionIdentifiers.independentClaims,
    })
    .from(caseLawDecisionIdentifiers)
    .where(inArray(caseLawDecisionIdentifiers.decisionId, ids));
  const judges = await db
    .select({
      decisionId: caseLawDecisionJudges.decisionId,
      role: caseLawDecisionJudges.role,
      position: caseLawDecisionJudges.position,
      name: caseLawDecisionJudges.nameAsPrinted,
      nameKey: caseLawDecisionJudges.nameKey,
      judgeId: caseLawDecisionJudges.judgeId,
    })
    .from(caseLawDecisionJudges)
    .where(inArray(caseLawDecisionJudges.decisionId, ids));
  const refs = await db
    .select({
      decisionId: caseLawCorpusPackRefs.decisionId,
      kind: caseLawCorpusPackRefs.kind,
      location: caseLawCorpusPackRefs.location,
    })
    .from(caseLawCorpusPackRefs)
    .where(inArray(caseLawCorpusPackRefs.decisionId, ids));
  const of = <T extends { decisionId: string }>(
    items: readonly T[],
    id: string,
  ) =>
    items
      .filter(({ decisionId }) => decisionId === id)
      .map(({ decisionId: _decision, ...item }) => item)
      .toSorted(byContent);
  return new Map(
    rows.map((row) => {
      const {
        id,
        slug: _slug,
        createdAt: _created,
        updatedAt: _updated,
        contentChangedAt: _contentChanged,
        writtenBy: _writer,
        sourceObservedAt: _observed,
        sourceObservationOrder: _order,
        projectionEpoch: _epoch,
        sourceRawS3Key,
        textS3Key,
        normalizedS3Key,
        astS3Key,
        parsedSourceRawS3Key,
        ...content
      } = row;
      return [
        row.sourceDocumentId,
        {
          ...content,
          text: payloadAt(textS3Key),
          storedSections: payloadAt(normalizedS3Key),
          ast: payloadAt(astS3Key),
          raw: payloadAt(sourceRawS3Key),
          provesItsRaw: parsedSourceRawS3Key === sourceRawS3Key,
          identifiers: of(identifiers, id),
          judges: of(judges, id),
          // Each reference names the very address its row points at.
          refs: of(refs, id).map(({ kind, location }) => ({
            kind,
            pointedAt: [
              textS3Key,
              normalizedS3Key,
              astS3Key,
              sourceRawS3Key,
            ].indexOf(location),
          })),
        },
      ];
    }),
  );
};

type StoredContent =
  Awaited<ReturnType<typeof contentByDocument>> extends Map<unknown, infer T>
    ? T
    : never;

const namesJudges = ({ author, dissenters }: Stated): boolean =>
  author !== "" || dissenters.length > 0;

/** The judges a decision names, each as the roster of its court knows them. */
const judgesStated = (
  { author, dissenters }: Stated,
  court: Stated["court"],
): StoredContent["judges"] =>
  [
    ...(author === ""
      ? []
      : [
          { role: DECISION_JUDGE_ROLE.PANEL_MEMBER, position: 0, name: author },
        ]),
    ...dissenters.map((name, position) => ({
      role: DECISION_JUDGE_ROLE.DISSENTING,
      position,
      name,
    })),
  ]
    .map((judge) => ({
      ...judge,
      nameKey: judgeNameKey(judge.name),
      judgeId: rosterIdOf(court, judge.name),
    }))
    .toSorted(byContent);

/**
 * What a replacement may do to a stored decision, from what the publisher
 * said then and says now: never from how the loader compares the two.
 */
const expectedReplacement = ({
  said,
  says,
  stored,
  inserted,
}: {
  said: Stated;
  says: Stated;
  /** What an insert of each stores. */
  stored: StoredContent;
  inserted: StoredContent;
}): {
  outcome: "excepted" | "replaced" | "unchanged";
  content: StoredContent;
} => {
  if (said.snapshot > says.snapshot) {
    return { outcome: "excepted", content: stored };
  }
  if (Bun.deepEquals({ ...said, snapshot: says.snapshot }, says)) {
    return { outcome: "unchanged", content: stored };
  }
  // A record that names no judge leaves the ones a decision has, each linked
  // to the roster of the court it now names.
  return {
    outcome: "replaced",
    content: {
      ...inserted,
      judges: judgesStated(namesJudges(says) ? says : said, says.court),
    },
  };
};

test("a replaced decision stores what an insert of its record would, and keeps its id, slug and incoming links", async () => {
  const before = corpusOf([1, 2, 3]);
  const after: Corpus = new Map([
    ...before,
    [
      1,
      stated(1, {
        paragraphs: [
          "The petition is granted.",
          "The judgment below is vacated and the case remanded.",
        ],
        caseName: "Renamed Petitioner v. Warden",
      }),
    ],
  ]);
  // What an insert of the newer records stores.
  await insertAll(after, "run-oracle");
  const inserted = await contentByDocument();

  await clear();
  await insertAll(before);
  const cited = await rowOf(1);
  const citing = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id: citing,
    sourceId: OTHER_SOURCE_ID,
    caseNumber: "No. 99-1",
    court: "Supreme Court of the United States",
    courtId: "scotus",
    country: courtListenerImport.country,
    language: "en",
  });
  const citation = createSafeId<"caseLawCitation">();
  await db.insert(caseLawCitations).values({
    id: citation,
    citingDecisionId: citing,
    citedDecisionId: cited.id,
    citationText: "502 U.S. 101",
  });
  const declared = {
    decisionId: cited.id,
    type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    value: "999 F.2d 1",
    normalizedValue: "999 f.2d 1",
    declaredAt: new Date("2026-12-01T00:00:00Z"),
  } as const;
  await db.insert(caseLawDecisionIdentifiers).values(declared);
  const untouched = await rowsByDocument();

  const part = await transform(after, "run-replace");
  expect(loadedSummary(await load(part, "replace"))).toEqual({
    inserted: 0,
    replaced: 1,
    unchanged: 2,
    excepted: 0,
  });

  const replaced = await rowOf(1);
  expect({ id: replaced.id, slug: replaced.slug }).toEqual({
    id: cited.id,
    slug: cited.slug,
  });
  expect(replaced.contentHash).not.toBe(cited.contentHash);
  expect(replaced.updatedAt.getTime()).toBeGreaterThan(
    cited.updatedAt.getTime(),
  );
  expect(replaced.createdAt).toEqual(cited.createdAt);
  // The citation into it, and the identifier someone else declared.
  expect(
    await db
      .select({ to: caseLawCitations.citedDecisionId })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.id, citation)),
  ).toEqual([{ to: cited.id }]);
  expect(
    await db.$count(
      caseLawDecisionIdentifiers,
      eq(caseLawDecisionIdentifiers.value, declared.value),
    ),
  ).toBe(1);
  await db
    .delete(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.value, declared.value));
  expect(await contentByDocument()).toEqual(inserted);
  // The rows that already said the same were not written.
  for (const n of [2, 3]) {
    expect((await rowOf(n)).writtenBy).toBe(
      untouched.get(clusterId(n))?.writtenBy ?? expect.unreachable(),
    );
  }
  expect(await activeReservations()).toBe(0);
});

test("an anchor the new document renames still leads to its text", async () => {
  const before = corpusOf([1]);
  await insertAll(before);
  const { id } = await rowOf(1);
  // An anchor follows its block's words, so a block that gains some is
  // anchored anew; the block beside it is not.
  const part = await transform(
    new Map([
      [
        1,
        stated(1, {
          paragraphs: stated(1).paragraphs.map((text, index) =>
            index === 0 ? `${text} So ordered.` : text,
          ),
        }),
      ],
    ]),
    "run-replace",
  );
  expect(loadedSummary(await load(part, "replace"))).toMatchObject({
    replaced: 1,
  });
  const redirects = await db
    .select({
      from: caseLawDecisionAnchorRedirects.fromAnchor,
      to: caseLawDecisionAnchorRedirects.toAnchor,
    })
    .from(caseLawDecisionAnchorRedirects)
    .where(eq(caseLawDecisionAnchorRedirects.decisionId, id));
  expect(redirects).toHaveLength(1);
  const { from, to } = redirects.at(0) ?? expect.unreachable();
  expect(to).not.toBeNull();
  expect(to).not.toBe(from);
});

test("a dry run tells text, structure and parser version apart, writes nothing, and a run then does what it counted", async () => {
  const before = corpusOf([1, 2, 3, 4, 5]);
  await insertAll(before);
  // An older parser read decision 4 exactly as today's does.
  await db
    .update(caseLawDecisions)
    .set({ parserVersion: sql`${caseLawDecisions.parserVersion} - 1` })
    .where(eq(caseLawDecisions.sourceDocumentId, clusterId(4)));
  const after: Corpus = new Map([
    ...before,
    [1, stated(1, { paragraphs: ["The petition is denied."] })],
    [2, stated(2, { quoted: true })],
    [3, stated(3, { caseName: "Another Petitioner v. Warden" })],
    [6, stated(6)],
  ]);
  const part = await transform(after, "run-replace");
  const rows = await rowsByDocument();
  const ledgerRows = await db.$count(caseLawBulkLoadShards);
  const puts = store.requests.filter(({ method }) => method === "PUT").length;

  expect(await survey(part)).toEqual({
    writes: "replace",
    shards: 2,
    decisions: 6,
    quarantined: {},
    textChanged: 1,
    structureOnly: 2,
    parserVersionOnly: 1,
    unchanged: 1,
    held: 1,
    exceptions: { "not-stored": 1 },
  });
  expect(await rowsByDocument()).toEqual(rows);
  expect(await db.$count(caseLawBulkLoadShards)).toBe(ledgerRows);
  expect(await db.$count(caseLawBulkLoadExceptions)).toBe(0);
  expect(store.requests.filter(({ method }) => method === "PUT").length).toBe(
    puts,
  );

  expect(loadedSummary(await load(part, "replace"))).toEqual({
    inserted: 0,
    replaced: 4,
    unchanged: 1,
    excepted: 1,
  });
  expect(await exceptionKinds()).toEqual(
    new Map([[clusterId(6), "not-stored"]]),
  );
  const written = await rowsByDocument();
  expect(written.size).toBe(5);
  // The newer parser's version is stored, and the row does not read as modified.
  const reread = written.get(clusterId(4)) ?? expect.unreachable();
  const older = rows.get(clusterId(4)) ?? expect.unreachable();
  expect(reread.parserVersion).toBe((older.parserVersion ?? 0) + 1);
  expect(reread.updatedAt).toEqual(older.updatedAt);
  expect(reread.contentChangedAt).toEqual(older.contentChangedAt);
  expect(written.get(clusterId(5))?.writtenBy).toBe(
    rows.get(clusterId(5))?.writtenBy ?? expect.unreachable(),
  );
});

const HELD_AT = new Date("2026-12-01T00:00:00Z");

test("a held decision stays as it is, named by what holds it", async () => {
  const numbers = [1, 2, 3, 4, 5, 6];
  await insertAll(corpusOf([...numbers, 7]));
  const hold = async (
    n: number,
    values: Partial<typeof caseLawDecisions.$inferInsert>,
  ) =>
    await db
      .update(caseLawDecisions)
      .set(values)
      .where(eq(caseLawDecisions.sourceDocumentId, clusterId(n)));
  await hold(1, {
    redactedAt: HELD_AT,
    fulltext: null,
    sections: null,
    documentAst: null,
    contentHash: null,
    sourceRaw: null,
  });
  await hold(2, { textWithdrawnAt: HELD_AT });
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: (await rowOf(3)).id,
    canonicalDecisionId: (await rowOf(7)).id,
  });
  await hold(4, { parserVersion: 9999 });
  await hold(5, {
    corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
    textS3Key: null,
    normalizedS3Key: null,
    astS3Key: null,
    contentHash: null,
  });
  const { astS3Key } = await rowOf(6);
  // Its AST pointer names an object the store does not hold.
  await hold(6, {
    astS3Key: astS3Key?.replace(/[0-9a-f]{8}/u, "00000000") ?? null,
  });
  const rows = await rowsByDocument();

  const part = await transform(
    new Map(
      numbers.map((n) => [
        n,
        stated(n, { paragraphs: [`Everything about matter ${n} changed.`] }),
      ]),
    ),
    "run-replace",
  );
  expect(loadedSummary(await load(part, "replace"))).toEqual({
    inserted: 0,
    replaced: 0,
    unchanged: 0,
    excepted: numbers.length,
  });
  expect(await exceptionKinds()).toEqual(
    new Map([
      [clusterId(1), "redacted"],
      [clusterId(2), "withdrawn"],
      [clusterId(3), "identity-retired"],
      [clusterId(4), "newer-stored"],
      [clusterId(5), "upload-pending"],
      [clusterId(6), "stored-unreadable"],
    ]),
  );
  expect(await rowsByDocument()).toEqual(rows);
  expect(await activeReservations()).toBe(0);
});

test("a run stopped after a committed chunk resumes from its ledger and replaces every decision once", async () => {
  const numbers = [1, 2, 3, 4, 5];
  await insertAll(corpusOf(numbers));
  const part = await transform(
    new Map(
      numbers.map((n) => [
        n,
        stated(n, { caseName: `Corrected ${n} v. State` }),
      ]),
    ),
    "run-replace",
  );
  let calls = 0;
  const dying: BulkLoadWriteDoor = async (work) => {
    calls += 1;
    const ran = await opened(work);
    if (calls === 2) {
      throw new Error("The task was stopped");
    }
    return ran;
  };
  expect(
    await rejectionOf(load(part, "replace", { write: dying })),
  ).toBeInstanceOf(Error);
  const ledger = async () =>
    await db
      .select({
        writes: caseLawBulkLoadShards.writes,
        replaced: caseLawBulkLoadShards.replaced,
        loadedAt: caseLawBulkLoadShards.loadedAt,
      })
      .from(caseLawBulkLoadShards)
      .where(eq(caseLawBulkLoadShards.runId, "run-replace"));
  const replacedSoFar = (await ledger()).reduce(
    (sum, { replaced }) => sum + replaced,
    0,
  );
  expect(replacedSoFar).toBeGreaterThan(0);
  expect(replacedSoFar).toBeLessThan(numbers.length);

  expect(loadedSummary(await load(part, "replace"))).toMatchObject({
    replaced: numbers.length - replacedSoFar,
  });
  const finished = await ledger();
  expect(finished.every(({ writes }) => writes === "replace")).toBe(true);
  expect(finished.every(({ loadedAt }) => loadedAt !== null)).toBe(true);
  expect(finished.reduce((sum, { replaced }) => sum + replaced, 0)).toBe(
    numbers.length,
  );
});

test("a transform run an insert opened is refused to a replacement, before anything is written", async () => {
  const corpus = corpusOf([1, 2]);
  const part = await transform(corpus, "run-insert");
  expect((await load(part, "insert")).type).toBe("loaded");
  const rows = await rowsByDocument();
  for (const dryRun of [true, false]) {
    expect(await load(part, "replace", { dryRun })).toMatchObject({
      type: "stopped",
      stop: { type: "refused", refusal: { type: "ledger-mismatch" } },
    });
  }
  expect(await rowsByDocument()).toEqual(rows);
});

test("a chunk whose packs do not land writes nothing and holds no reservation", async () => {
  await insertAll(corpusOf([1, 2]));
  const rows = await rowsByDocument();
  const part = await transform(
    new Map([
      [1, stated(1, { paragraphs: ["Reversed."] })],
      [2, stated(2)],
    ]),
    "run-replace",
  );
  const refused: typeof putCorpusPacks = async () =>
    await Promise.resolve(
      Result.err(new CorpusPackError({ message: "the store refused" })),
    );
  expect(await load(part, "replace", { putPacks: refused })).toMatchObject({
    type: "stopped",
    stop: { type: "attempts-exhausted", last: "payloads-unstaged" },
  });
  expect(await rowsByDocument()).toEqual(rows);
  expect(await activeReservations()).toBe(0);
  // Nothing it left behind holds the next run off.
  expect(loadedSummary(await load(part, "replace"))).toEqual({
    inserted: 0,
    replaced: 1,
    unchanged: 1,
    excepted: 0,
  });
});

/**
 * A load whose process dies once its packs have landed: from then on it
 * reaches the database no more, not even to release what it reserved.
 */
const dyingAfterUpload = (): Pick<BulkLoadRunOptions, "putPacks" | "write"> => {
  const loader = { alive: true };
  const mortalDb: ScopedDb = async (work) => {
    if (!loader.alive) {
      throw new Error("The process is gone");
    }
    return await scopedDb(work);
  };
  return {
    putPacks: async (options) => {
      const landed = await putCorpusPacks(options);
      loader.alive = false;
      return landed;
    },
    write: async (work) =>
      await opened(
        async (_scopedDb, signal, lane) => await work(mortalDb, signal, lane),
      ),
  };
};

const reservations = async () =>
  await db
    .select({
      id: caseLawCorpusUploadIntents.id,
      status: caseLawCorpusUploadIntents.status,
      packKey: caseLawCorpusUploadIntents.packKey,
      leaseExpiresAt: caseLawCorpusUploadIntents.leaseExpiresAt,
      nextCleanupAt: caseLawCorpusUploadIntents.nextCleanupAt,
    })
    .from(caseLawCorpusUploadIntents);

/** Two stored decisions whose replacement died holding both reservations. */
const replacementCutOff = async () => {
  await insertAll(corpusOf([1, 2]));
  const part = await transform(editedCorpus([1, 2]), "run-replace");
  const rows = await rowsByDocument();
  await Result.tryPromise({
    try: async () => await load(part, "replace", dyingAfterUpload()),
    catch: (cause) => cause,
  });
  expect(await rowsByDocument()).toEqual(rows);
  const left = await reservations();
  expect(left.map(({ status }) => status)).toEqual([
    CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
    CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
  ]);
  return { part, left };
};

test("a replacement whose process died holding its uploads is resumed at once", async () => {
  const { part } = await replacementCutOff();

  // The first try takes them over: no attempt is left to wait on.
  expect(
    loadedSummary(
      await load(part, "replace", {
        chunking: { initial: 2, floor: 2, attempts: 1, leaseBudgetMs: 60_000 },
      }),
    ),
  ).toEqual({ inserted: 0, replaced: 2, unchanged: 0, excepted: 0 });

  expect(await reservations()).toEqual([]);
});

test("a resumed replacement cut into other chunks leaves the first upload to cleanup, due when its lease ends", async () => {
  const { part, left } = await replacementCutOff();

  expect(
    loadedSummary(
      await load(part, "replace", {
        chunking: { initial: 1, floor: 1, attempts: 1, leaseBudgetMs: 60_000 },
      }),
    ),
  ).toEqual({ inserted: 0, replaced: 2, unchanged: 0, excepted: 0 });

  const byId = (rows: Awaited<ReturnType<typeof reservations>>) =>
    rows.toSorted((a, b) => (a.id < b.id ? -1 : 1));
  expect(byId(await reservations())).toEqual(
    byId(
      left.map((reservation) => ({
        ...reservation,
        status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
        nextCleanupAt: reservation.leaseExpiresAt,
      })),
    ),
  );
});

test("a replacement never takes over what another run reserved", async () => {
  const { left } = await replacementCutOff();
  const rows = await rowsByDocument();
  const other = await transform(editedCorpus([1, 2]), "run-other");

  expect(await load(other, "replace")).toMatchObject({
    type: "stopped",
    stop: { type: "attempts-exhausted", last: "payloads-unstaged" },
  });

  expect(await rowsByDocument()).toEqual(rows);
  expect(await reservations()).toEqual(left);
});

const storedPuts = () =>
  store.requests.filter(({ method }) => method === "PUT").length;

test("a decision an older parser read alike keeps its stored files and uploads nothing", async () => {
  const corpus = corpusOf([1, 2]);
  await insertAll(corpus);
  await db
    .update(caseLawDecisions)
    .set({ parserVersion: sql`${caseLawDecisions.parserVersion} - 1` })
    .where(eq(caseLawDecisions.sourceId, SOURCE_ID));
  const before = await rowsByDocument();
  const refs = await db.select().from(caseLawCorpusPackRefs);
  const puts = storedPuts();

  expect(
    loadedSummary(
      await load(await transform(corpus, "run-replace"), "replace"),
    ),
  ).toMatchObject({ replaced: 2 });

  expect(storedPuts()).toBe(puts);
  expect(await db.select().from(caseLawCorpusPackRefs)).toEqual(refs);
  for (const [document, row] of await rowsByDocument()) {
    const old = before.get(document) ?? expect.unreachable();
    expect(row.parserVersion).toBe((old.parserVersion ?? 0) + 1);
    expect([
      row.textS3Key,
      row.normalizedS3Key,
      row.astS3Key,
      row.sourceRawS3Key,
      row.contentHash,
      row.fulltextBytes,
    ]).toEqual([
      old.textS3Key,
      old.normalizedS3Key,
      old.astS3Key,
      old.sourceRawS3Key,
      old.contentHash,
      old.fulltextBytes,
    ]);
    expect(row.parsedSourceRawS3Key).toBe(row.sourceRawS3Key);
  }
});

test("a later snapshot of the same decision changes nothing, and an earlier one never replaces it", async () => {
  await insertAll(corpusOf([1]));
  const rows = await rowsByDocument();
  const later = stated(1, { snapshot: "2026-09-30" });
  expect(
    loadedSummary(
      await load(
        await transform(new Map([[1, later]]), "run-later"),
        "replace",
      ),
    ),
  ).toMatchObject({ replaced: 0, unchanged: 1 });
  expect(await rowsByDocument()).toEqual(rows);

  const earlier = stated(1, {
    snapshot: "2026-03-31",
    paragraphs: ["An older reading."],
  });
  expect(
    loadedSummary(
      await load(
        await transform(new Map([[1, earlier]]), "run-earlier"),
        "replace",
      ),
    ),
  ).toMatchObject({ replaced: 0, excepted: 1 });
  expect(await exceptionKinds()).toEqual(
    new Map([[clusterId(1), "newer-stored"]]),
  );
  expect(await rowsByDocument()).toEqual(rows);
});

const judgesOf = async (n: number) =>
  await db
    .select({
      name: caseLawDecisionJudges.nameAsPrinted,
      judgeId: caseLawDecisionJudges.judgeId,
    })
    .from(caseLawDecisionJudges)
    .where(eq(caseLawDecisionJudges.decisionId, (await rowOf(n)).id));

test("a decision moved to another court keeps no link to the old court's judges", async () => {
  await insertAll(
    new Map([
      [1, stated(1, { author: "White" })],
      [2, stated(2, { author: "Souter" })],
      [3, stated(3, { author: "White" })],
    ]),
  );
  expect(await judgesOf(1)).toEqual([
    { name: "White", judgeId: rosterIdOf("scotus", "White") },
  ]);
  const part = await transform(
    new Map([
      // Neither of these records names a judge; the third names the same one.
      [1, stated(1, { court: "ca9", author: "" })],
      [2, stated(2, { court: "ca9", author: "" })],
      [3, stated(3, { court: "ca9", author: "White" })],
    ]),
    "run-replace",
  );
  expect(loadedSummary(await load(part, "replace"))).toMatchObject({
    replaced: 3,
  });
  const onNewCourt = rosterIdOf("ca9", "White");
  expect(onNewCourt).not.toBeNull();
  expect(await judgesOf(1)).toEqual([{ name: "White", judgeId: onNewCourt }]);
  expect(await judgesOf(2)).toEqual([{ name: "Souter", judgeId: null }]);
  expect(await judgesOf(3)).toEqual([{ name: "White", judgeId: onNewCourt }]);
});

/** A transform whose binary read under this version of the shared text rule. */
const readUnderRule =
  (version: number) =>
  (planned: PlannedDecision): PlannedDecision =>
    planned.type === "admitted"
      ? {
          ...planned,
          record: {
            ...planned.record,
            parseProof: {
              ...planned.record.parseProof,
              sharedTextRuleVersions: { [RTF_RESIDUE_RULE_ID]: version },
            },
          },
        }
      : planned;

test("a decision is stored under the text rules its transform read by, and an older transform never replaces it", async () => {
  const current = sharedTextRuleVersion(
    RTF_RESIDUE_RULE_ID,
    SHARED_TEXT_RULE_CURRENT_VERSIONS,
  );
  const older = current - 1;
  expect(older).toBeGreaterThan(
    sharedTextRuleVersion(RTF_RESIDUE_RULE_ID, null),
  );
  const proofOf = ({
    sharedTextRuleEpoch: epoch,
    sharedTextRuleVersions: versions,
  }: Awaited<ReturnType<typeof rowOf>>) => ({ epoch, versions });
  const proofUnder = (version: number) => {
    const versions = { [RTF_RESIDUE_RULE_ID]: version };
    return { epoch: sharedTextRuleEpoch(versions), versions };
  };

  const inserted = await transform(
    corpusOf([1]),
    "run-insert",
    readUnderRule(older),
  );
  expect(loadedSummary(await load(inserted, "insert"))).toMatchObject({
    inserted: 1,
  });
  expect(proofOf(await rowOf(1))).toEqual(proofUnder(older));

  // Read alike under a newer rule: only the proof is new.
  const reread = await transform(corpusOf([1]), "run-reread");
  expect(loadedSummary(await load(reread, "replace"))).toMatchObject({
    replaced: 1,
  });
  expect(proofOf(await rowOf(1))).toEqual(proofUnder(current));

  const rows = await rowsByDocument();
  const stale = await transform(
    editedCorpus([1]),
    "run-stale",
    readUnderRule(older),
  );
  expect(loadedSummary(await load(stale, "replace"))).toMatchObject({
    replaced: 0,
    excepted: 1,
  });
  expect(await exceptionKinds()).toEqual(
    new Map([[clusterId(1), "newer-stored"]]),
  );
  expect(await rowsByDocument()).toEqual(rows);
});

/** Takes the citation graph: every statement after it runs under its lock. */
const GRAPH_LOCK = "citation_resolution_walk";

test("a chunk issues as many statements under the graph lock for three decisions as for two", async () => {
  const statements: string[] = [];
  const logged = transactionScopedDb(
    drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
      logger: {
        logQuery: (query) => {
          statements.push(query);
        },
      },
    }),
  );
  const door: BulkLoadWriteDoor = async (work) => ({
    type: "ran",
    value: await work(logged, new AbortController().signal, {
      foldPopulation: async () =>
        await Promise.resolve({
          outcome: "done",
          deltas: 0,
          calendarDeltas: 0,
          steps: 1,
        }),
    }),
  });
  const statementsOf = async (numbers: readonly number[]) => {
    await clear();
    await insertAll(corpusOf(numbers));
    const part = await transform(
      new Map(
        numbers.map((n) => [
          n,
          stated(n, {
            paragraphs: [`Everything about matter ${n} changed.`],
            caseName: `Corrected ${n} v. State`,
            docketNumber: `No. 92-${1000 + n}`,
            page: 200 + n,
            author: n % 2 === 0 ? "" : "Souter",
            court: "ca9",
          }),
        ]),
      ),
      "run-replace",
    );
    statements.length = 0;
    expect(
      loadedSummary(
        await load(part, "replace", {
          write: door,
          chunking: {
            initial: 3,
            floor: 1,
            attempts: 1,
            leaseBudgetMs: 60_000,
          },
        }),
      ),
    ).toMatchObject({ replaced: numbers.length });
    const locked = statements.findIndex((query) => query.includes(GRAPH_LOCK));
    expect(locked).toBeGreaterThanOrEqual(0);
    // Whatever their parameters, so that one issued per decision is named.
    return statements.slice(locked).map((query) =>
      query
        .replaceAll(/\s+/gu, " ")
        .replaceAll(/stella_scope_[0-9a-f]+/gu, "stella_scope")
        .replaceAll(/\$\d+(?:::\w+)?|\bdefault\b/gu, "?")
        .replaceAll(/\(\?(?:, \?)*\)/gu, "(?)")
        .replaceAll(/\(\?\)(?:, \(\?\))+/gu, "(?)")
        .replaceAll(/\[\?(?:, \?)*\]/gu, "[?]"),
    );
  };
  // Two decisions: one names its judge, the other leaves it to be linked again.
  const two = await statementsOf([1, 2]);
  expect(await statementsOf([1, 2, 3])).toEqual(two);
});

/** Pack transfers that first let another writer act once. */
const putAfter = (act: () => Promise<unknown>): typeof putCorpusPacks => {
  let acted = false;
  return async (...args) => {
    if (!acted) {
      acted = true;
      await act();
    }
    return await putCorpusPacks(...args);
  };
};

const editedCorpus = (numbers: readonly number[]): Corpus =>
  new Map(
    numbers.map((n) => [
      n,
      stated(n, { paragraphs: [`Everything about matter ${n} changed.`] }),
    ]),
  );

test("a decision taken down while its replacement uploads stays taken down", async () => {
  await insertAll(corpusOf([1, 2]));
  const withdrawn = async () =>
    await db
      .update(caseLawDecisions)
      .set({ textWithdrawnAt: HELD_AT })
      .where(eq(caseLawDecisions.sourceDocumentId, clusterId(1)));
  const before = await rowOf(1);

  expect(
    loadedSummary(
      await load(
        await transform(editedCorpus([1, 2]), "run-replace"),
        "replace",
        {
          putPacks: putAfter(withdrawn),
        },
      ),
    ),
  ).toEqual({ inserted: 0, replaced: 1, unchanged: 0, excepted: 1 });

  expect(await exceptionKinds()).toEqual(
    new Map([[clusterId(1), "withdrawn"]]),
  );
  const after = await rowOf(1);
  expect(after.textWithdrawnAt).toEqual(HELD_AT);
  expect(after.contentHash).toBe(before.contentHash);
  expect(after.textS3Key).toBe(before.textS3Key);
  expect(await activeReservations()).toBe(0);
});

test("a row another writer changed while its replacement uploads is compared again", async () => {
  await insertAll(corpusOf([1, 2]));
  const { caseNumber } = await rowOf(1);
  const part = await transform(editedCorpus([1, 2]), "run-replace");
  const retries: unknown[] = [];
  expect(
    loadedSummary(
      await load(part, "replace", {
        putPacks: putAfter(
          async () =>
            await db
              .update(caseLawDecisions)
              .set({ caseNumber: "No. 91-9999", updatedAt: HELD_AT })
              .where(eq(caseLawDecisions.sourceDocumentId, clusterId(1))),
        ),
        log: (event, fields) => {
          retries.push([event, fields]);
        },
      }),
    ),
  ).toMatchObject({ replaced: 2, excepted: 0 });
  expect(JSON.stringify(retries)).toContain("stored-moved");
  expect((await rowOf(1)).caseNumber).toBe(caseNumber);
  expect(await activeReservations()).toBe(0);
});

test("a stored document that cannot be read for now is read again, never excepted", async () => {
  await insertAll(corpusOf([1]));
  const part = await transform(editedCorpus([1]), "run-replace");
  store.failNext({ method: "GET", code: "AccessDenied", status: 403 });
  const retries: unknown[] = [];
  expect(
    loadedSummary(
      await load(part, "replace", {
        log: (event, fields) => {
          retries.push([event, fields]);
        },
      }),
    ),
  ).toEqual({ inserted: 0, replaced: 1, unchanged: 0, excepted: 0 });
  expect(JSON.stringify(retries)).toContain("stored-unread");
});

test("a replaced decision is indexed again in the generation that holds it, and an unchanged one is not", async () => {
  await db.insert(corpusIndexGenerations).values(
    (
      [
        ["case_law_v11", "serving"],
        ["case_law_v13", "building"],
      ] as const
    ).map(([generation, status]) => ({
      family: "case_law" as const,
      generation,
      cluster: "q09" as const,
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS[generation],
      ),
      status,
    })),
  );
  const routed = await db.transaction(
    async (tx) =>
      await setCorpusIndexRouteModeTx(testTransaction(tx), {
        family: "case_law",
        generation: "case_law_v11",
        jurisdiction: courtListenerImport.country,
        mode: "erase-only",
        actor: "operator:test",
        reason: "a US load builds into the partial generation",
      }),
  );
  expect(routed.isOk()).toBe(true);
  await insertAll(corpusOf([1, 2]));
  const epochs = async () => {
    const states = await db
      .select({
        id: corpusIndexProjectionStates.entityId,
        generation: corpusIndexProjectionStates.generation,
        action: corpusIndexProjectionStates.desiredAction,
        epoch: corpusIndexProjectionStates.desiredEpoch,
      })
      .from(corpusIndexProjectionStates);
    const rows = await rowsByDocument();
    return [1, 2].map((n) =>
      states
        .filter(({ id }) => id === rows.get(clusterId(n))?.id)
        .map(
          ({ generation, action, epoch }) => `${generation}@${action}@${epoch}`,
        ),
    );
  };
  expect(await epochs()).toEqual([
    ["case_law_v13@upsert@1"],
    ["case_law_v13@upsert@1"],
  ]);

  expect(
    loadedSummary(
      await load(
        await transform(
          new Map([...editedCorpus([1]), [2, stated(2)]]),
          "run-replace",
        ),
        "replace",
      ),
    ),
  ).toMatchObject({ replaced: 1, unchanged: 1 });
  expect(await epochs()).toEqual([
    ["case_law_v13@upsert@2"],
    ["case_law_v13@upsert@1"],
  ]);
});

const statedArbitrary = (n: number): fc.Arbitrary<Stated> =>
  fc.record({
    paragraphs: fc.uniqueArray(
      fc.constantFrom(
        `The petition in matter ${n} is granted.`,
        `The judgment below in matter ${n} is vacated.`,
        "It is so ordered.",
        "Justice White dissents from the denial of certiorari.",
      ),
      { minLength: 1, maxLength: 3 },
    ),
    quoted: fc.boolean(),
    caseName: fc.constantFrom(`Petitioner ${n} v. Warden`, `In re Matter ${n}`),
    docketNumber: fc.constantFrom(`No. 91-${1000 + n}`, `No. 92-${1000 + n}`),
    page: fc.constantFrom(100 + n, 200 + n),
    author: fc.constantFrom("White", "Souter", ""),
    dissenters: fc.shuffledSubarray(["White", "Souter"]),
    court: fc.constantFrom("scotus", "ca9"),
    snapshot: fc.constantFrom("2026-03-31", "2026-06-30", "2026-09-30"),
  });

const PROPERTY_RUNS = 10;
const SIZE = 3;

test(
  "replacing any stored corpus stores what inserting the newer one would, and replacing again writes nothing",
  async () => {
    const corpus = fc
      .tuple(...Array.from({ length: SIZE }, (_, n) => statedArbitrary(n)))
      .map((versions): Corpus => new Map(versions.entries()));
    await assertProperty(
      "replacing any stored corpus stores what inserting the newer one would, and replacing again writes nothing",
      fc.asyncProperty(corpus, corpus, async (before, after) => {
        await clear();
        await insertAll(after, "run-oracle");
        const inserted = await contentByDocument();
        await clear();
        await insertAll(before);
        const stored = await contentByDocument();
        const addressed = (rows: Awaited<ReturnType<typeof rowsByDocument>>) =>
          new Map([...rows.values()].map(({ id, slug }) => [id, slug]));
        const addresses = addressed(await rowsByDocument());
        const expected = new Map(
          [...after].map(([n, says]) => [
            clusterId(n),
            expectedReplacement({
              said: before.get(n) ?? expect.unreachable(),
              says,
              stored: stored.get(clusterId(n)) ?? expect.unreachable(),
              inserted: inserted.get(clusterId(n)) ?? expect.unreachable(),
            }),
          ]),
        );
        const counted = (
          outcome: ReturnType<typeof expectedReplacement>["outcome"],
        ) =>
          [...expected.values()].filter((each) => each.outcome === outcome)
            .length;

        expect(
          loadedSummary(
            await load(await transform(after, "run-first"), "replace"),
          ),
        ).toEqual({
          inserted: 0,
          replaced: counted("replaced"),
          unchanged: counted("unchanged"),
          excepted: counted("excepted"),
        });
        expect(await contentByDocument()).toEqual(
          new Map(
            [...expected].map(([document, { content }]) => [document, content]),
          ),
        );
        const replaced = await rowsByDocument();
        expect(addressed(replaced)).toEqual(addresses);

        expect(
          loadedSummary(
            await load(await transform(after, "run-second"), "replace"),
          ),
        ).toEqual({
          inserted: 0,
          replaced: 0,
          unchanged: counted("replaced") + counted("unchanged"),
          excepted: counted("excepted"),
        });
        expect(await rowsByDocument()).toEqual(replaced);
      }),
      { numRuns: PROPERTY_RUNS },
    );
  },
  propertyTestTimeout(120_000),
);
