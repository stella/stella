import type { PGlite } from "@electric-sql/pglite";
/**
 * The expansion dictionary's word counts come from the decisions' canonical
 * text. The oracle is the statistic Postgres itself takes over the same
 * searchable text (`ts_stat`), as an installation that keeps the Postgres
 * search projection would count it.
 */
import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, isNotNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { isSurfaceForm } from "@stll/legal-morphology/dictionary";
import { normalizeUnicode } from "@stll/text-normalize";

import {
  caseLawDecisions,
  caseLawSearchDocuments,
  caseLawSources,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { indexDecision } from "@/api/lib/legal-search/case-law-search-index";
import {
  readVocabularyPage,
  type VocabularyPage,
} from "@/api/lib/legal-search/expansion-vocabulary";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const DB_TEST_TIMEOUT_MS = 120_000;

let client: PGlite;
let db: ReturnType<typeof drizzle>;
const sourceId = createSafeId<"caseLawSource">();
const closedSourceId = createSafeId<"caseLawSource">();
/** What the stored text object of a key holds. */
const stored = new Map<string, string>();
let docket = 0;

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.insert(caseLawSources).values([
    caseLawSourceRow({ id: sourceId, name: "Vocabulary" }),
    caseLawSourceRow({
      id: closedSourceId,
      adapterKey: "withheld",
      name: "withheld",
      descriptor: {
        allowsDerivedAi: false,
        allowsRedistribution: false,
        attribution: null,
        license: "restricted",
      },
    }),
  ]);
}, DB_TEST_TIMEOUT_MS);

afterAll(async () => {
  await client.close();
});

type SeedOptions = Partial<typeof caseLawDecisions.$inferInsert> & {
  text: string;
};

/** A decision under canonical storage: its row holds a key and no text. */
const seedDecision = async ({ text, ...columns }: SeedOptions) => {
  docket += 1;
  const id = createSafeId<"caseLawDecision">();
  const textS3Key = `case-law/text/${docket}`;
  stored.set(textS3Key, text);
  await db.insert(caseLawDecisions).values({
    caseNumber: `25 Cdo ${docket}/2024`,
    contentHash: "a".repeat(64),
    country: "CZE",
    court: "Nejvyšší soud",
    fulltext: null,
    id,
    language: "cs",
    sourceId,
    textS3Key,
    ...columns,
  });
  return id;
};

const vocabularyOf = async (
  language: "cs" | "pl" | "sk",
  pageSize: number,
  unreadable: ReadonlySet<string> = new Set(),
) => {
  const tokens = new Map<string, number>();
  let counted = 0;
  let unread = 0;
  let pages = 0;
  const walk = async (afterId: VocabularyPage["lastId"]): Promise<void> => {
    const page = await readVocabularyPage({
      readTransaction: transactionScopedDb(db),
      language,
      afterId,
      pageSize,
      readText: async ({ fulltext, textS3Key }) =>
        await Result.tryPromise(async () => {
          if (textS3Key !== null && unreadable.has(textS3Key)) {
            return await Promise.reject(
              new TypeError("storage did not answer"),
            );
          }
          return textS3Key === null
            ? fulltext
            : (stored.get(textS3Key) ?? null);
        }),
    });
    if (page.lastId === null) {
      return;
    }
    pages += 1;
    counted += page.counted;
    unread += page.unread;
    for (const [word, documents] of page.tokens) {
      tokens.set(word, (tokens.get(word) ?? 0) + documents);
    }
    await walk(page.lastId);
  };
  await walk(null);
  return { tokens, counted, unread, pages };
};

const sorted = (tokens: ReadonlyMap<string, number>) =>
  [...tokens].toSorted(([left], [right]) => (left < right ? -1 : 1));

describe("the expansion vocabulary", () => {
  // timeout: seeds, projects and walks the decisions on embedded Postgres.
  test(
    "holds the words and frequencies of the searchable text, however it is paged",
    async () => {
      const paragraphs = [
        "Žalobce se domáhal náhrady škody. Škoda vznikla vadným plněním.",
        "Soud o škodě rozhodl; NÁHRADA škody a\u0301no § 2910 obč. zák.",
        // Decomposed, as text extracted from a PDF often is.
        normalizeUnicode("Žalobce se domáhal náhrady škody.", "NFD"),
        // Longer than one parsed part, with a word that occurs in several.
        `${"Soud posoudil věc podle spisu. ".repeat(9000)}Závěrečnéslovo.`,
        "Jen čísla 12 34 a znaky \u0000 <b> &.",
      ];
      for (const text of paragraphs) {
        await seedDecision({ text });
      }
      // Without a stored object the row's own text and sections serve.
      const inRow = await seedDecision({
        contentHash: null,
        fulltext: "Text uložený v řádku.",
        text: "",
        textS3Key: null,
      });
      const inSections = await seedDecision({
        contentHash: null,
        sections: [
          {
            index: 0,
            text: "Oddíl odůvodnění.",
            title: null,
            type: "argumentation",
          },
        ],
        text: "",
        textS3Key: null,
      });
      await seedDecision({
        language: "sk",
        text: "Náhrada škody po slovensky.",
      });
      await seedDecision({
        sourceId: closedSourceId,
        text: "Uzavřenézdroje nejsou slovník.",
      });
      await seedDecision({
        text: "Staženýtext se nečte.",
        textWithdrawnAt: new Date("2026-03-02T12:00:00Z"),
      });

      const whole = await vocabularyOf("cs", 1000);
      expect(whole).toMatchObject({ counted: 7, unread: 0, pages: 1 });
      expect(whole.tokens.get("škody")).toBe(3);
      expect(whole.tokens.get("závěrečnéslovo")).toBe(1);
      expect(whole.tokens.get("posoudil")).toBe(1);
      expect(whole.tokens.get("řádku")).toBe(1);
      expect(whole.tokens.get("odůvodnění")).toBe(1);
      expect(whole.tokens.has("slovensky")).toBe(false);
      expect(whole.tokens.has("uzavřenézdroje")).toBe(false);
      expect(whole.tokens.has("staženýtext")).toBe(false);

      for (const pageSize of [1, 3]) {
        const paged = await vocabularyOf("cs", pageSize);
        expect(sorted(paged.tokens)).toEqual(sorted(whole.tokens));
        expect(paged.counted).toBe(whole.counted);
      }

      // The oracle: the same decisions with their text in the row, projected.
      const rows = await db
        .select({
          id: caseLawDecisions.id,
          textS3Key: caseLawDecisions.textS3Key,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId));
      for (const { id, textS3Key } of rows) {
        if (id !== inRow && id !== inSections && textS3Key !== null) {
          await db
            .update(caseLawDecisions)
            .set({
              fulltext: (stored.get(textS3Key) ?? "").replaceAll("\u0000", " "),
            })
            .where(eq(caseLawDecisions.id, id));
        }
        await indexDecision(id, transactionScopedDb(db), {
          provider: "pg-fts",
          resolveConfig: async () => ({
            regconfig: "simple",
            useUnaccent: true,
          }),
        });
      }
      const statistic = await db.execute<{ word: string; ndoc: number }>(sql`
        SELECT word, ndoc FROM ts_stat($$
          SELECT to_tsvector('simple', normalize(searchable_text, NFC))
          FROM case_law_search_documents sd
          JOIN case_law_decisions d ON d.id = sd.decision_id
          WHERE sd.language = 'cs' AND d.text_withdrawn_at IS NULL
        $$)
      `);
      expect(sorted(whole.tokens)).toEqual(
        sorted(
          new Map(
            statistic.rows
              .filter(({ word }) => isSurfaceForm(word))
              .map(({ word, ndoc }) => [word, ndoc]),
          ),
        ),
      );

      // Emptying the projection changes nothing: the build does not read it.
      await db
        .delete(caseLawSearchDocuments)
        .where(isNotNull(caseLawSearchDocuments.decisionId));
      expect(sorted((await vocabularyOf("cs", 1000)).tokens)).toEqual(
        sorted(whole.tokens),
      );
    },
    DB_TEST_TIMEOUT_MS,
  );

  test("holds no word of a decision redacted before the build", async () => {
    const REDACTED_COURT = "Vymazanýsoud";
    const REDACTED_TEXT = "Vymazanéslovo.";
    const id = await seedDecision({
      court: REDACTED_COURT,
      language: "sk",
      text: REDACTED_TEXT,
    });
    // Shown, the decision's own words are counted.
    const before = await vocabularyOf("sk", 1000);
    expect(before.tokens.get("vymazanýsoud")).toBe(1);
    expect(before.tokens.get("vymazanéslovo")).toBe(1);

    // A redacted row holds no payload; the schema refuses one that does.
    await db
      .update(caseLawDecisions)
      .set({
        contentHash: null,
        redactedAt: new Date("2026-03-02T12:00:00Z"),
        textS3Key: null,
      })
      .where(eq(caseLawDecisions.id, id));

    const after = await vocabularyOf("sk", 1000);
    expect(after.counted).toBe(before.counted - 1);
    expect(after.tokens.has("vymazanýsoud")).toBe(false);
    expect(after.tokens.has("vymazanéslovo")).toBe(false);
  });

  test("counts a text that cannot be read apart from one without words", async () => {
    const id = await seedDecision({ language: "pl", text: "Nieczytelny." });
    const [row] = await db
      .select({ textS3Key: caseLawDecisions.textS3Key })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id));
    await seedDecision({ language: "pl", text: "" });

    const { counted, tokens, unread } = await vocabularyOf(
      "pl",
      1000,
      new Set([row?.textS3Key ?? ""]),
    );
    expect({ counted, unread }).toEqual({ counted: 1, unread: 1 });
    expect(tokens.has("nieczytelny")).toBe(false);
    expect(tokens.has("nejvyšší")).toBe(true);
  });
});
