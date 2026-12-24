import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { drizzle } from "drizzle-orm/pglite";

import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";

import { caseLawSources } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

export const openSourceId = createSafeId<"caseLawSource">();
export const withheldSourceId = createSafeId<"caseLawSource">();

const [firstCountry] = PUBLIC_CASE_LAW_COUNTRIES;
export const homeCountry = firstCountry ?? panic("No public case-law country");

export const WITHHELD_DESCRIPTOR = {
  allowsDerivedAi: false,
  allowsRedistribution: false,
  attribution: null,
  license: "restricted",
} as const;

/** A database of one open and one withheld source, no decision stored yet. */
export const createFilterScopeDatabase = async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  await db.insert(caseLawSources).values([
    caseLawSourceRow({ id: openSourceId, adapterKey: "scope-open" }),
    caseLawSourceRow({
      id: withheldSourceId,
      adapterKey: "scope-withheld",
      descriptor: WITHHELD_DESCRIPTOR,
    }),
  ]);
  return { client, db };
};

export const readerDb = (database: ReturnType<typeof drizzle>) =>
  asTestRaw<CaseLawPublicReadDb>(
    async <T>(read: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
      await withPublicLawReaderRole(
        database,
        async (roleTx) =>
          await read(asTestRaw<CaseLawPublicReadTransaction>(roleTx)),
      ),
  );

export const foldPopulation = async (client: PGlite, batchSize: number) =>
  (
    await client.query<{ done: boolean }>(
      "SELECT done FROM public.fold_case_law_population_counts($1)",
      [batchSize],
    )
  ).rows.at(0)?.done === true;

/**
 * Folds everything queued. The in-process database keeps its write-ahead log
 * in memory until a checkpoint, so each drained queue ends with one: a file
 * that queues many changes would otherwise hold the log of all of them.
 */
export const drainPopulation = async (client: PGlite) => {
  for (let batch = 0; batch < 64; batch += 1) {
    // db-await-in-loop: the fold owner drains its queue in bounded batches.
    if (await foldPopulation(client, 2048)) {
      await client.exec("CHECKPOINT");
      return;
    }
  }
  panic("The population fold did not drain");
};

export type CapturedStatement = { text: string; params: unknown[] };

/** The reader, its statements kept apart from the role setup. */
export const capturingReaderDb = (
  client: PGlite,
  captured: CapturedStatement[],
) => {
  const capturing = drizzle({
    client,
    logger: {
      logQuery: (text, params) => {
        if (!/^\s*set\b/iu.test(text)) {
          captured.push({ text, params });
        }
      },
    },
  });
  return readerDb(capturing);
};

export const planSharedBlocks = (root: Record<string, unknown>): number => {
  const hit = root["Shared Hit Blocks"];
  const read = root["Shared Read Blocks"];
  return (
    (typeof hit === "number" ? hit : 0) + (typeof read === "number" ? read : 0)
  );
};

/** Each captured statement executed and explained as the public reader. */
export const plansOf = async (
  client: PGlite,
  captured: readonly CapturedStatement[],
) => {
  const plans: unknown[] = [];
  for (const { text, params } of captured) {
    // db-await-in-loop: a scope read issues at most one statement; each is measured in turn.
    plans.push(
      await client.transaction(async (tx) => {
        await tx.query("SET LOCAL ROLE stella_public_law_reader");
        return (
          await tx.query(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
            params,
          )
        ).rows;
      }),
    );
  }
  return plans;
};
