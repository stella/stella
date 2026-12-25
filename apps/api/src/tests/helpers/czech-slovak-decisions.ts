import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  caseLawCourtWeights,
  caseLawDecisions,
  caseLawFtsConfigs,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { COURT_WEIGHT_SEED } from "@/api/handlers/case-law/court-weight-seed";
import { decisionCitationKeyOf } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { indexDecision } from "@/api/lib/legal-search/case-law-search-index";
import type { CorpusIndexHit } from "@/api/lib/legal-search/corpus-index-client";
import {
  corpusIndexGroupContractForJurisdiction,
  corpusIndexReadTarget,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  type CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { buildCaseLawProjectionDocuments } from "@/api/lib/legal-search/corpus-index-projection-builder";
import { readCaseLawRankingSignals } from "@/api/lib/legal-search/corpus-index-projection-ranking-signals";
import { corpusIndexId } from "@/api/lib/legal-search/index-naming";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { WITHHELD_DESCRIPTOR } from "@/api/tests/helpers/controlled-source-row";
import { heldProjection } from "@/api/tests/helpers/held-corpus-projection";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

type Entry = {
  /** The last digits of the decision's id: the order equal results fall in. */
  idEnd: number;
  country: "CZE" | "SVK";
  court: string;
  caseNumber: string;
  ecli: string | null;
  decisionDate: string;
  decisionType: string;
  text: string;
  /** Its source stopped allowing the decision to be shown. */
  withheld?: true;
  /** One version of a judgment published in several languages. */
  version?: { language: string; group: string };
};

const languageOf = ({ country, version }: Entry): string =>
  version?.language ?? (country === "CZE" ? "cs" : "sk");

const LIMITATION_CZ = "Promlčení nároku nastalo uplynutím lhůty.";
const LIMITATION_SK = "Premlčanie nároku nastalo uplynutím lehoty.";
const DEPOSIT = "Smlouva o úschově byla uzavřena písemně.";
const LEASE = "Výpověď z nájmu byla doručena včas.";

/**
 * Invented decisions, small enough to work out by hand which ones a search
 * must return and in which order.
 */
const ENTRIES = {
  // "promlčení": five shown decisions and a withheld one, all on other days.
  supremeOrder: {
    idEnd: 11,
    country: "CZE",
    court: "Nejvyšší soud",
    caseNumber: "21 Cdo 102/2023",
    ecli: "ECLI:CZ:NS:2023:21.CDO.102.2023.1",
    decisionDate: "2023-06-20",
    decisionType: "usnesení",
    text: LIMITATION_CZ,
  },
  supremeJudgment: {
    idEnd: 12,
    country: "CZE",
    court: "Nejvyšší soud",
    caseNumber: "21 Cdo 101/2023",
    ecli: "ECLI:CZ:NS:2023:21.CDO.101.2023.1",
    decisionDate: "2023-03-10",
    decisionType: "rozsudek",
    text: LIMITATION_CZ,
  },
  constitutionalFinding: {
    idEnd: 13,
    country: "CZE",
    court: "Ústavní soud",
    caseNumber: "I. ÚS 103/22",
    ecli: "ECLI:CZ:US:2022:1.US.103.22.1",
    decisionDate: "2022-11-05",
    decisionType: "nález",
    text: LIMITATION_CZ,
  },
  regionalOrder: {
    idEnd: 14,
    country: "CZE",
    court: "Krajský soud v Brně",
    caseNumber: "15 Co 105/2021",
    ecli: null,
    decisionDate: "2021-09-30",
    decisionType: "usnesení",
    text: LIMITATION_CZ,
  },
  regionalJudgment: {
    idEnd: 15,
    country: "CZE",
    court: "Krajský soud v Brně",
    caseNumber: "15 Co 104/2021",
    ecli: null,
    decisionDate: "2021-02-15",
    decisionType: "rozsudek",
    text: LIMITATION_CZ,
  },
  withheldSupreme: {
    idEnd: 16,
    country: "CZE",
    court: "Nejvyšší soud",
    caseNumber: "21 Cdo 107/2023",
    ecli: "ECLI:CZ:NS:2023:21.CDO.107.2023.1",
    decisionDate: "2023-05-02",
    decisionType: "rozsudek",
    text: LIMITATION_CZ,
    withheld: true,
  },

  // "úschově": the same words at one court, so every match is equally good.
  equalA: {
    idEnd: 21,
    country: "CZE",
    court: "Okresní soud v Kolíně",
    caseNumber: "7 C 21/2020",
    ecli: null,
    decisionDate: "2020-01-10",
    decisionType: "rozsudek",
    text: DEPOSIT,
  },
  equalB: {
    idEnd: 22,
    country: "CZE",
    court: "Okresní soud v Kolíně",
    caseNumber: "7 C 22/2020",
    ecli: null,
    decisionDate: "2020-01-10",
    decisionType: "rozsudek",
    text: DEPOSIT,
  },
  equalC: {
    idEnd: 23,
    country: "CZE",
    court: "Okresní soud v Kolíně",
    caseNumber: "7 C 23/2020",
    ecli: null,
    decisionDate: "2020-01-10",
    decisionType: "rozsudek",
    text: DEPOSIT,
  },
  equalWithheld: {
    idEnd: 24,
    country: "CZE",
    court: "Okresní soud v Kolíně",
    caseNumber: "7 C 24/2020",
    ecli: null,
    decisionDate: "2020-01-10",
    decisionType: "rozsudek",
    text: DEPOSIT,
    withheld: true,
  },
  equalD: {
    idEnd: 25,
    country: "CZE",
    court: "Okresní soud v Kolíně",
    caseNumber: "7 C 25/2020",
    ecli: null,
    decisionDate: "2020-01-10",
    decisionType: "rozsudek",
    text: DEPOSIT,
  },
  equalE: {
    idEnd: 26,
    country: "CZE",
    court: "Okresní soud v Kolíně",
    caseNumber: "7 C 26/2020",
    ecli: null,
    decisionDate: "2020-01-10",
    decisionType: "rozsudek",
    text: DEPOSIT,
  },

  // "nájmu": one text at three levels of court. The higher the court, the
  // lower the id, so an order that fell back to the id would show.
  leaseConstitutional: {
    idEnd: 31,
    country: "CZE",
    court: "Ústavní soud",
    caseNumber: "II. ÚS 31/19",
    ecli: null,
    decisionDate: "2019-04-01",
    decisionType: "nález",
    text: LEASE,
  },
  leaseRegional: {
    idEnd: 32,
    country: "CZE",
    court: "Krajský soud v Brně",
    caseNumber: "15 Co 32/2019",
    ecli: null,
    decisionDate: "2019-04-02",
    decisionType: "rozsudek",
    text: LEASE,
  },
  leaseDistrict: {
    idEnd: 33,
    country: "CZE",
    court: "Okresní soud v Kolíně",
    caseNumber: "7 C 33/2019",
    ecli: null,
    decisionDate: "2019-04-03",
    decisionType: "rozsudek",
    text: LEASE,
  },

  // One docket number, filed at two courts. The higher court has the lower id
  // and the older decision, so no other order passes for the courts' own.
  sharedRegional: {
    idEnd: 51,
    country: "CZE",
    court: "Krajský soud v Brně",
    caseNumber: "8 C 61/2019",
    ecli: null,
    decisionDate: "2019-05-10",
    decisionType: "rozsudek",
    text: "Náhrada škody byla přiznána.",
  },
  sharedDistrict: {
    idEnd: 52,
    country: "CZE",
    court: "Okresní soud v Kolíně",
    caseNumber: "8 C 61/2019",
    ecli: null,
    decisionDate: "2020-05-10",
    decisionType: "rozsudek",
    text: "Náhrada škody byla zamítnuta.",
  },

  // A decision, and two whose text cites its docket beside one nobody holds.
  pledgeNamed: {
    idEnd: 53,
    country: "CZE",
    court: "Nejvyšší soud",
    caseNumber: "29 Cdo 53/2018",
    ecli: "ECLI:CZ:NS:2018:29.CDO.53.2018.1",
    decisionDate: "2018-06-01",
    decisionType: "rozsudek",
    text: "Zástavní právo zaniklo splněním dluhu.",
  },
  pledgeRegional: {
    idEnd: 54,
    country: "CZE",
    court: "Krajský soud v Brně",
    caseNumber: "15 Co 54/2019",
    ecli: null,
    decisionDate: "2019-07-01",
    decisionType: "rozsudek",
    text: "Zástavní právo řeší 29 Cdo 53/2018 a 29 Cdo 99/2018 shodně.",
  },
  pledgeDistrict: {
    idEnd: 55,
    country: "CZE",
    court: "Okresní soud v Kolíně",
    caseNumber: "7 C 55/2019",
    ecli: null,
    decisionDate: "2019-08-01",
    decisionType: "rozsudek",
    text: "Zástavní právo řeší 29 Cdo 53/2018 a 29 Cdo 99/2018 shodně.",
  },

  // One judgment in two languages, both of which hold the Czech words.
  translatedCzech: {
    idEnd: 56,
    country: "CZE",
    court: "Nejvyšší soud",
    caseNumber: "29 Cdo 56/2018",
    ecli: null,
    decisionDate: "2018-09-01",
    decisionType: "rozsudek",
    text: "Zástavní právo trvá.",
    version: { language: "cs", group: "translated-judgment" },
  },
  translatedEnglish: {
    idEnd: 57,
    country: "CZE",
    court: "Nejvyšší soud",
    caseNumber: "29 Cdo 56/2018",
    ecli: null,
    decisionDate: "2018-09-01",
    decisionType: "rozsudek",
    text: "The pledge (zástavní právo) subsists.",
    version: { language: "en", group: "translated-judgment" },
  },

  // "premlčanie": the Slovak decisions. The Czech word is another word.
  slovakOrder: {
    idEnd: 41,
    country: "SVK",
    court: "Najvyšší súd Slovenskej republiky",
    caseNumber: "4Cdo/202/2023",
    ecli: "ECLI:SK:NSSR:2023:4100000202.1",
    decisionDate: "2023-10-12",
    decisionType: "Uznesenie",
    text: LIMITATION_SK,
  },
  slovakJudgment: {
    idEnd: 42,
    country: "SVK",
    court: "Najvyšší súd Slovenskej republiky",
    caseNumber: "4Cdo/201/2022",
    ecli: "ECLI:SK:NSSR:2022:4100000201.1",
    decisionDate: "2022-05-12",
    decisionType: "Rozsudok",
    text: LIMITATION_SK,
  },
  slovakRegional: {
    idEnd: 43,
    country: "SVK",
    court: "Krajský súd v Žiline",
    caseNumber: "9Co/203/2021",
    ecli: "ECLI:SK:KSZA:2021:5100000203.1",
    decisionDate: "2021-03-04",
    decisionType: "Rozsudok",
    text: LIMITATION_SK,
  },
  slovakWithheld: {
    idEnd: 44,
    country: "SVK",
    court: "Najvyšší súd Slovenskej republiky",
    caseNumber: "4Cdo/204/2023",
    ecli: "ECLI:SK:NSSR:2023:4100000204.1",
    decisionDate: "2023-01-20",
    decisionType: "Rozsudok",
    text: LIMITATION_SK,
    withheld: true,
  },
} as const satisfies Record<string, Entry>;

export type DecisionName = keyof typeof ENTRIES;

const DECISIONS = Object.entries(ENTRIES).map(([name, entry]) => ({
  // SAFETY: the keys of the literal above are exactly its names.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.entries widens literal keys to string
  name: name as DecisionName,
  id: toSafeId<"caseLawDecision">(
    `00000000-0000-7000-8000-0000000000${String(entry.idEnd)}`,
  ),
  revision: createSafeId<"corpusIndexProjectionIntent">(),
  entry: entry satisfies Entry as Entry,
}));

export const CZECH_SLOVAK_DECISION_NAMES: readonly DecisionName[] =
  DECISIONS.map(({ name }) => name);

const NAME_BY_ID: ReadonlyMap<string, DecisionName> = new Map(
  DECISIONS.map(({ id, name }) => [String(id), name]),
);

/** The hits of a page as the names above, so an expectation reads as one. */
export const decisionNames = (
  hits: readonly { decisionId: string }[],
): DecisionName[] =>
  hits.map(
    ({ decisionId }) =>
      NAME_BY_ID.get(decisionId) ?? panic("A hit outside the corpus"),
  );

type CzechSlovakManifest = (typeof CORPUS_INDEX_MANIFESTS)["case_law_v10"];

/** The index a search of `country` reads in `manifest`, once it serves. */
export const czechSlovakServingTarget = (
  manifest: CzechSlovakManifest,
  country: Entry["country"],
) => {
  const groups = new Set([
    corpusIndexGroupContractForJurisdiction(manifest, country).indexGroup,
  ]);
  const resolution = corpusIndexReadTarget({
    manifest,
    jurisdiction: country,
    attestedGroups: groups,
    enrolledGroups: groups,
  });
  if (resolution.type !== "ready") {
    return panic(`The index of ${country} is not ready`);
  }
  return {
    ...resolution.target,
    manifest,
    serving: {
      family: "case_law",
      generation: manifest.generation,
      cluster: manifest.cluster,
    } as const,
  };
};

export type CzechSlovakDecisions = {
  caseLawDb: CaseLawPublicReadDb;
  close: () => Promise<void>;
  /** What the index holds of each decision, as production projects it. */
  documentsOf: (name: DecisionName) => readonly CorpusIndexHit[];
};

/**
 * A database holding the decisions, their text rows and their applied index
 * copies, each written by the code that writes them in production. The
 * withheld ones were indexed while their source was still open: withdrawing
 * the permission leaves the rows and copies behind for a time, and it is then
 * that a search must not show them.
 */
export const openCzechSlovakDecisions = async (
  manifest: CzechSlovakManifest,
): Promise<CzechSlovakDecisions> => {
  const { generation } = manifest;
  const client = await createTestPglite();
  const db = drizzle({ client });
  await client.exec(
    "CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)",
  );
  const caseLawDb = asTestRaw<CaseLawPublicReadDb>(
    async <T>(fn: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
      await withPublicLawReaderRole(db, async (roleTx) => {
        const readTx = {
          select: roleTx.select.bind(roleTx),
          query: roleTx.query,
          execute: async (statement: Parameters<typeof roleTx.execute>[0]) => {
            const result = await roleTx.execute(statement);
            return Object.assign(result.rows, { rows: result.rows });
          },
        };
        return await fn(asTestRaw<CaseLawPublicReadTransaction>(readTx));
      }),
  );

  const textConfig = { regconfig: "simple", useUnaccent: true };
  await db
    .insert(caseLawFtsConfigs)
    .values(
      ["cs", "sk", "en"].map((language) => ({ language, ...textConfig })),
    );
  await db
    .insert(caseLawCourtWeights)
    .values(
      COURT_WEIGHT_SEED.filter(
        ({ country }) => country === "CZE" || country === "SVK",
      ).map((row) => ({ id: createSafeId<"caseLawCourtWeight">(), ...row })),
    );

  const openSource = createSafeId<"caseLawSource">();
  const closingSource = createSafeId<"caseLawSource">();
  const sourceOf = ({ withheld }: Entry) =>
    withheld === true ? closingSource : openSource;
  await db.insert(caseLawSources).values([
    caseLawSourceRow({ adapterKey: "open", id: openSource, name: "open" }),
    caseLawSourceRow({
      adapterKey: "closing",
      id: closingSource,
      name: "closing",
    }),
  ]);
  await db.insert(caseLawDecisions).values(
    DECISIONS.map(({ id, entry }) => ({
      id,
      sourceId: sourceOf(entry),
      caseNumber: entry.caseNumber,
      citationKey: decisionCitationKeyOf({
        caseNumber: entry.caseNumber,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        country: entry.country,
      }),
      ecli: entry.ecli,
      court: entry.court,
      country: entry.country,
      language: languageOf(entry),
      languageGroupKey: entry.version?.group ?? null,
      decisionDate: entry.decisionDate,
      decisionType: entry.decisionType,
      contentHash: "czech-slovak",
      fulltext: entry.text,
    })),
  );
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation,
    cluster: manifest.cluster,
    manifestDigest: corpusIndexManifestDigest(manifest),
    status: "building",
  });

  const signals = await db.transaction(
    async (tx) =>
      await readCaseLawRankingSignals(
        testTransaction(tx),
        DECISIONS.map(({ id }) => id),
      ),
  );
  const documents = new Map<DecisionName, readonly CorpusIndexHit[]>();
  for (const { id, name, entry, revision } of DECISIONS) {
    // db-await-in-loop: one fixture decision at a time through production's writer.
    const indexed = await indexDecision(
      id,
      async (callback) => await transactionScopedDb(db)(callback),
      {
        provider: "pg-fts",
        resolveConfig: async () => await Promise.resolve(textConfig),
      },
    );
    if (Result.isError(indexed)) {
      panic(`The text row of ${name} was not written`, indexed.error);
    }
    documents.set(
      name,
      buildCaseLawProjectionDocuments({
        manifest,
        input: {
          family: "case_law",
          documentId: id,
          sourceId: sourceOf(entry),
          jurisdiction: entry.country,
          language: languageOf(entry),
          documentType: entry.decisionType,
          contentHash: "czech-slovak",
          redistributionEligible: true,
          redacted: false,
          listingOnly: false,
          retired: false,
          courtSentences: [],
          provisionKeys: [],
          rankingSignals: signals.get(id) ?? panic("No signals for a fixture"),
          vacatedFrom: null,
          caseNumber: entry.caseNumber,
          identifiersOmitted: 0,
          identifiers: [],
          court: entry.court,
          courtId: null,
          decisionDate: entry.decisionDate,
          ecli: entry.ecli,
          metadata: null,
        },
        payload: { text: entry.text, ast: null },
        revision,
        projectionEpoch: 1n,
      }),
    );
  }

  const held = DECISIONS.map(({ id, entry, revision }) =>
    heldProjection({
      entityId: id,
      generation,
      indexId: corpusIndexId(generation, entry.country),
      intentId: revision,
    }),
  );
  await db
    .insert(corpusIndexProjectionIntents)
    .values(held.map(({ intent }) => intent));
  await db
    .insert(corpusIndexProjectionStates)
    .values(held.map(({ state }) => state));

  await db
    .update(caseLawSources)
    .set({ descriptor: WITHHELD_DESCRIPTOR })
    .where(eq(caseLawSources.id, closingSource));

  return {
    caseLawDb,
    close: async () => {
      await client.close();
    },
    documentsOf: (name) =>
      documents.get(name) ?? panic(`No index copy of ${name}`),
  };
};
