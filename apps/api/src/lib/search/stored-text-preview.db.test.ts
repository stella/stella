import type { PGlite } from "@electric-sql/pglite";
/**
 * A decision's preview answers alike from its search projection and from its
 * stored text where the language is parsed as the query is; from the stored
 * text it marks the query's words in every language.
 */
import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { normalizeUnicode } from "@stll/text-normalize";

import {
  caseLawDecisions,
  caseLawFtsConfigs,
  caseLawSearchDocuments,
  caseLawSources,
} from "@/api/db/schema";
import { decisionPreviewReader } from "@/api/handlers/search/preview";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { indexDecision } from "@/api/lib/legal-search/case-law-search-index";
import { LIMITS } from "@/api/lib/limits";
import { readSearchPreview } from "@/api/lib/search/preview";
import {
  STORED_TEXT_PASSAGE_CHARACTERS,
  STORED_TEXT_PASSAGE_LIMIT,
} from "@/api/lib/search/preview-passages";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { executeRowsScopedDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const DB_TEST_TIMEOUT_MS = 120_000;

const FTS_CONFIGS = {
  cs: { regconfig: "simple", useUnaccent: true },
  sk: { regconfig: "simple", useUnaccent: true },
  // Accents stay distinct here, so the language's own row has to be applied.
  xa: { regconfig: "simple", useUnaccent: false },
  en: { regconfig: "english", useUnaccent: true },
} as const;

type FixtureLanguage = keyof typeof FTS_CONFIGS;

let client: PGlite;
let db: ReturnType<typeof drizzle>;
const sourceId = createSafeId<"caseLawSource">();
let docket = 0;

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, name: "Stored text preview" }));
  await db
    .insert(caseLawFtsConfigs)
    .values(
      Object.entries(FTS_CONFIGS).map(([language, config]) => ({
        language,
        ...config,
      })),
    )
    .onConflictDoNothing();
}, DB_TEST_TIMEOUT_MS);

afterAll(async () => {
  await client.close();
});

const caseLawDb = Object.assign(
  async <T>(read: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
    await withPublicLawReaderRole(
      db,
      async (tx) => await read(asTestRaw<CaseLawPublicReadTransaction>(tx)),
    ),
  caseLawPublicReadDb,
);

const seedDecision = async (language: FixtureLanguage, text: string | null) => {
  docket += 1;
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    caseNumber: `25 Cdo ${docket}/2024`,
    country: "CZE",
    court: "Nejvyšší soud",
    ecli: `ECLI:CZ:NS:2024:25.CDO.${docket}.2024`,
    fulltext: text,
    id,
    language,
    sourceId,
  });
  return id;
};

type PreviewOptions = {
  id: string;
  provider: "corpus-index" | "pg-fts";
  query: string;
  storedText: string;
  excerpt?: string;
};

const headingOf = async (id: string) => {
  const [heading] = await db
    .select({
      caseNumber: caseLawDecisions.caseNumber,
      court: caseLawDecisions.court,
      ecli: caseLawDecisions.ecli,
    })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, toSafeId<"caseLawDecision">(id)))
    .limit(1);
  return heading ?? panic("Expected a seeded decision");
};

const previewOf = async ({
  id,
  provider,
  query,
  storedText,
  excerpt,
}: PreviewOptions) => {
  const preview = (
    await readSearchPreview(
      {
        query,
        excerpt,
        resultId: id,
        type: "case-law",
        organizationId: toSafeId<"organization">("org_preview"),
        userId: toSafeId<"user">("user_preview"),
        accessibleWorkspaceIds: [],
      },
      executeRowsScopedDb(transactionScopedDb(db)),
      {
        provider,
        readDecision: async (statement) =>
          (await db.execute<Record<string, unknown>>(statement)).rows,
        readDecisionText: async () =>
          provider === "pg-fts"
            ? panic("The projection's preview read the stored text")
            : {
                ...(await headingOf(id)),
                identifiers: [],
                text: { type: "shown", text: storedText },
              },
        runStoredTextStatement: async (statement) =>
          (await db.execute<Record<string, unknown>>(statement)).rows,
      },
    )
  ).unwrap();
  return preview?.type === "chat-messages" || preview === null
    ? panic("A decision previews as text")
    : preview;
};

const marksOf = (content: string): string[] =>
  Array.from(content.matchAll(/<mark>(.*?)<\/mark>/gu), ([, word]) =>
    normalizeUnicode(word ?? "", "NFC"),
  );

const FILLER = "Soud posoudil věc podle spisu a vyslechl účastníky. ";
const CZECH =
  "Žalobce se domáhal náhrady škody. Škoda vznikla vadným plněním; o škodě rozhodl soud. Příčinná souvislost byla prokázána.";
const SLOVAK =
  "Žalobca sa domáhal náhrady škody. Škoda vznikla vadným plnením; o škode rozhodol súd. Dôvodné bolo dovolanie, najmä ľahostajný prístup.";

describe("a stored text preview marks what the projection's preview marks", () => {
  test.each([
    {
      name: "Czech word forms of one stem",
      language: "cs",
      text: CZECH,
      query: "škod",
      marks: ["škody", "Škoda", "škodě"],
    },
    {
      name: "Czech words typed without accents",
      language: "cs",
      text: CZECH,
      query: "pricinna souvislost",
      marks: ["Příčinná", "souvislost"],
    },
    {
      name: "Slovak word forms of one stem",
      language: "sk",
      text: SLOVAK,
      query: "škod",
      marks: ["škody", "Škoda", "škode"],
    },
    {
      name: "Slovak letters with carons and circumflexes",
      language: "sk",
      text: SLOVAK,
      query: "dovodne lahostajny",
      marks: ["Dôvodné", "ľahostajný"],
    },
    {
      name: "decomposed accents in the source",
      language: "cs",
      text: "Žalobce se domáhal na\u0301hrady s\u030Ckody.",
      query: "náhrady",
      marks: ["náhrady"],
    },
    {
      name: "Arabic letter variants, digits and wide spaces",
      language: "cs",
      text: "المادّة ١٢ من القانون\u00a0\u3000الأساسي ﬁnding ŁÓDŹ İstanbul.",
      query: "الاساسي 12",
      marks: ["١٢", "الأساسي"],
    },
    {
      name: "a phrase and a negated word",
      language: "cs",
      text: CZECH,
      query: '"příčinná souvislost" NOT smlouva',
      marks: ["Příčinná", "souvislost"],
    },
  ] as const)("$name", async ({ language, marks, query, text }) => {
    const id = await seedDecision(language, text);
    expect(
      Result.isOk(
        await indexDecision(id, transactionScopedDb(db), {
          provider: "pg-fts",
          resolveConfig: async () => FTS_CONFIGS[language],
        }),
      ),
    ).toBe(true);

    const projected = await previewOf({
      id,
      provider: "pg-fts",
      query,
      storedText: text,
    });
    const stored = await previewOf({
      id,
      provider: "corpus-index",
      query,
      storedText: text,
    });

    expect(stored).toEqual(projected);
    expect(stored.type).toBe("highlighted-html");
    expect(marksOf(stored.content)).toEqual([...marks]);
  });

  test.each([
    { query: "neexistuje", marks: [] },
    { query: "", marks: [] },
  ] as const)("without a match, asked for $query", async ({ marks, query }) => {
    const id = await seedDecision("cs", CZECH);
    await indexDecision(id, transactionScopedDb(db), {
      provider: "pg-fts",
      resolveConfig: async () => FTS_CONFIGS.cs,
    });
    const ask = { id, query, storedText: CZECH };
    const stored = await previewOf({ ...ask, provider: "corpus-index" });
    const projected = await previewOf({ ...ask, provider: "pg-fts" });
    expect(marksOf(stored.content)).toEqual([...marks]);
    expect(marksOf(projected.content)).toEqual([...marks]);
    expect(stored.content).toContain(CZECH.slice(0, 20));
  });
});

// The projection parses a passage by its language's settings, which the
// locator query does not share; the stored text is parsed as the query is.
describe("a stored text preview marks by one rule for every language", () => {
  test.each([
    {
      name: "a word typed with its accents, where accents stay distinct",
      language: "xa",
      text: CZECH,
      query: "škody",
      marks: ["škody"],
    },
    {
      name: "a word typed without them",
      language: "xa",
      text: CZECH,
      query: "skody",
      marks: ["škody"],
    },
    {
      name: "a word a stemmer would shorten",
      language: "en",
      text: "The court awarded damages.",
      query: "damages",
      marks: ["damages"],
    },
    {
      name: "a word that begins longer ones",
      language: "en",
      text: "The court awarded Damages for the damage.",
      query: "damage",
      marks: ["Damages", "damage"],
    },
    {
      name: "a word a language's settings leave out as too common",
      language: "en",
      text: "The court heard who may sue.",
      query: "who",
      marks: ["who"],
    },
  ] as const)("$name", async ({ language, marks, query, text }) => {
    const ask = {
      id: await seedDecision(language, null),
      provider: "corpus-index",
      storedText: text,
    } as const;
    const preview = await previewOf({ ...ask, query });
    expect(preview.type).toBe("highlighted-html");
    expect(marksOf(preview.content)).toEqual([...marks]);
    // The text's own letters come back around and inside the marks: without
    // them the preview is a piece of the unsearched text, letter for letter.
    const unsearched = await previewOf({ ...ask, query: "" });
    expect(unsearched.content).toEndWith(text);
    expect(unsearched.content).toContain(
      preview.content.replaceAll(/<\/?mark>/gu, ""),
    );
  });
});

test("a projection row without the decision's text does not hide the stored text", async () => {
  const id = await seedDecision("sk", null);
  await db.insert(caseLawSearchDocuments).values({
    decisionId: id,
    language: "sk",
    searchableText: "identifiers only",
    title: "identifiers only",
  });

  const preview = await previewOf({
    id,
    provider: "corpus-index",
    query: "dovolanie",
    storedText: SLOVAK,
  });

  expect(marksOf(preview.content)).toEqual(["dovolanie"]);
});

describe("a match in a long decision", () => {
  const MATCH = "Věc se týkala předkupního práva.";
  /** More than the passages of one preview hold. */
  const LONG = FILLER.repeat(
    Math.ceil(
      (STORED_TEXT_PASSAGE_CHARACTERS * STORED_TEXT_PASSAGE_LIMIT) /
        FILLER.length,
    ) + 1,
  );
  const previewLong = async (storedText: string, excerpt?: string) =>
    await previewOf({
      id: await seedDecision("cs", null),
      provider: "corpus-index",
      query: "předkupního",
      storedText,
      ...(excerpt === undefined ? {} : { excerpt }),
    });

  test("is found past the first passage", async () => {
    const found = await previewLong(
      `${FILLER.repeat(3000)}${MATCH} ${FILLER.repeat(3000)}`,
    );
    expect(marksOf(found.content)).toEqual(["předkupního"]);
    expect(found.content.length).toBeLessThanOrEqual(
      LIMITS.searchPreviewResponseCharacterLimit,
    );
  });

  test("is stated as unlocated past the searched part", async () => {
    const beyond = await previewLong(`${LONG}${MATCH}`);
    expect(beyond.type).toBe("beginning-only");
    expect(beyond.content).toContain("Nejvyšší soud");
  });

  test("is found anywhere through the search's own excerpt", async () => {
    const found = await previewLong(
      `${LONG}${MATCH} ${LONG}`,
      "týkala\npředkupního práva.",
    );
    expect(marksOf(found.content)).toEqual(["předkupního"]);
  });

  // timeout: each case parses about two million characters on embedded Postgres.
  // The excerpt comes from the client: a wrong one costs time, not the answer.
  test.each([
    { name: "text of another place", excerpt: "Soud posoudil věc podle spisu" },
    { name: "a place without the words", excerpt: "Konec tohoto rozhodnutí." },
    { name: "words the text lacks", excerpt: "smyšlený úryvek" },
    { name: "SQL and pattern characters", excerpt: "'); SELECT (.*)+ $1 --" },
  ])(
    "is answered the same with a wrong excerpt: $name",
    async ({ excerpt }) => {
      // The match stands in the last passage a preview searches.
      const lastPassage = FILLER.repeat(
        Math.floor(
          (STORED_TEXT_PASSAGE_CHARACTERS * (STORED_TEXT_PASSAGE_LIMIT - 1)) /
            FILLER.length,
        ),
      );
      const id = await seedDecision("cs", null);
      for (const query of ["předkupního", "Nejvyšší", "neexistuje"]) {
        const ask = {
          id,
          provider: "corpus-index",
          query,
          storedText: `${lastPassage}${MATCH} ${LONG}Konec tohoto rozhodnutí.`,
        } as const;
        const answer = await previewOf({ ...ask, excerpt });
        expect(answer).toEqual(await previewOf(ask));
        expect(answer.content).not.toContain("smyšlený");
        expect(answer.content).not.toContain("SELECT");
        expect(marksOf(answer.content).length > 0).toBe(query !== "neexistuje");
      }
    },
    DB_TEST_TIMEOUT_MS,
  );

  test("is not claimed for a text read to its end", async () => {
    const absent = await previewLong(FILLER, "not in the text");
    expect(absent.type).toBe("plain-text");
    expect(marksOf(absent.content)).toEqual([]);
  });
});

test("markup and control characters in the stored text stay text", async () => {
  const id = await seedDecision("cs", null);
  const { content } = await previewOf({
    id,
    provider: "corpus-index",
    query: "škody",
    storedText:
      "Je-li 1 < 2, náhrada\u0000škody \uD800 & nákladů <script>x</script>",
  });
  expect(content).toContain("1 &lt; 2, náhrada");
  expect(content).toContain("&amp; nákladů");
  expect(content).not.toContain("<script>");
});

describe("a decision whose text is not shown previews no text", () => {
  const SECRET = "neveřejnéslovo";
  const HIDDEN_AT = new Date("2026-03-02T12:00:00Z");

  // Every copy a decision's state still lets exist holds the text: only that
  // state may keep it from the reader.
  const hiddenPreview = async (
    hidden: Partial<typeof caseLawDecisions.$inferInsert>,
  ) => {
    const id = await seedDecision("cs", `Text ${SECRET}.`);
    await db.insert(caseLawSearchDocuments).values({
      decisionId: id,
      language: "cs",
      searchableText: `Text ${SECRET}.`,
      title: SECRET,
    });
    await db
      .update(caseLawDecisions)
      .set({
        textS3Key: "case-law/text/hidden",
        contentHash: "a".repeat(64),
        ...hidden,
      })
      .where(eq(caseLawDecisions.id, id));
    return (
      await readSearchPreview(
        {
          query: SECRET,
          resultId: id,
          type: "case-law",
          organizationId: toSafeId<"organization">("org_preview"),
          userId: toSafeId<"user">("user_preview"),
          accessibleWorkspaceIds: [],
        },
        executeRowsScopedDb(transactionScopedDb(db)),
        {
          provider: "corpus-index",
          readDecisionText: decisionPreviewReader(caseLawDb),
        },
      )
    ).unwrap();
  };

  test("redacted", async () => {
    expect(
      JSON.stringify(
        await hiddenPreview({
          // A redacted row holds no payload; the schema refuses one that does.
          contentHash: null,
          fulltext: null,
          redactedAt: HIDDEN_AT,
          textS3Key: null,
        }),
      ),
    ).not.toContain(SECRET);
  });

  test("withdrawn", async () => {
    const preview = await hiddenPreview({ textWithdrawnAt: HIDDEN_AT });
    expect(preview?.type).toBe("plain-text");
    expect(JSON.stringify(preview)).not.toContain(SECRET);
  });
});
