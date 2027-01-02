import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * A database for statute readers: seeded through `db`, read through
 * `legislationDb`, which holds the public reader's role as production does.
 */
export const createLegislationTestDb = async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  await db.execute(sql`SET TIME ZONE 'UTC'`);
  await db.execute(
    sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
  );
  const legislationDb: LegislationReadDb = async (read) =>
    await withPublicLawReaderRole(
      db,
      async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
    );
  return { client, db, legislationDb };
};

/** The EU's source as its loader declares it: one act in many languages. */
export const EU_SOURCE_DESCRIPTOR = {
  license: "cc-by",
  attribution: "© European Union, https://eur-lex.europa.eu/",
  allowsRedistribution: true,
  allowsDerivedAi: true,
  languageMode: "multilingual",
} as const;
