import { PGlite } from "@electric-sql/pglite";
import { afterAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { caseLawLanguageVersionRank } from "@stll/api-contract/case-law-reading-languages";
import { assertProperty } from "@stll/property-testing";

import {
  authenticLanguageTag,
  DECISION_AUTHENTIC_LANGUAGE_METADATA_KEY,
} from "@/api/lib/case-law/decision-language";
import {
  AUTHORITY_LANGUAGE_TAGS,
  languageVersionRankSql,
} from "@/api/lib/case-law/decision-language-sql";

const client = new PGlite();
const db = drizzle({ client });

afterAll(async () => {
  await client.close();
});

/** The rank the database gives one version, read through the SQL twin. */
const rankInSql = async (
  language: string,
  authorityCode: string | null,
  readingLanguages: readonly string[],
) => {
  const metadata =
    authorityCode === null
      ? {}
      : {
          [DECISION_AUTHENTIC_LANGUAGE_METADATA_KEY]: [{ code: authorityCode }],
        };
  const { rows } = await db.execute<{ rank: number }>(
    sql`SELECT ${languageVersionRankSql(
      {
        language: sql`${language}::text`,
        metadata: sql`${JSON.stringify(metadata)}::text::jsonb`,
      },
      readingLanguages,
    )} AS rank`,
  );
  return rows.at(0)?.rank;
};

// The list and shelf read the order in SQL; the API and web read it through
// the owner. Both must rank every version alike.
test("case-law-reading-languages.sql-rank-parity", async () => {
  await assertProperty(
    "case-law-reading-languages.sql-rank-parity",
    fc.asyncProperty(
      fc.constantFrom(
        "cs",
        "de",
        "en",
        "fr",
        "pt-BR",
        "pt_br",
        "SK",
        "ga",
        "not a tag",
        "",
      ),
      fc.option(
        fc.constantFrom(...Object.keys(AUTHORITY_LANGUAGE_TAGS), "deu", "XXX"),
      ),
      fc.uniqueArray(fc.constantFrom("cs", "de", "en", "fr", "pt", "sk"), {
        maxLength: 5,
      }),
      async (language, authorityCode, readingLanguages) => {
        expect(await rankInSql(language, authorityCode, readingLanguages)).toBe(
          caseLawLanguageVersionRank(language, {
            readingLanguages,
            caseLanguage: authenticLanguageTag(authorityCode),
          }),
        );
      },
    ),
    { numRuns: 60 },
  );
});
