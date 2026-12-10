import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { rejectionOf } from "@stll/property-testing/rejection";

import { authRelationsPart } from "@/api/db/auth-schema";
import {
  caseLawSources,
  corpusIndexGenerationRouteModes,
  corpusIndexGenerations,
  relations,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import {
  admitBulkLoad,
  BULK_LOAD_FREE_STORAGE_MARGIN,
  BULK_LOAD_PROJECTED_BYTES_PER_DECISION,
} from "@/api/handlers/case-law/ingestion/bulk-load/admission";
import { toSafeId } from "@/api/lib/branded-types";
import type { RdsFreeStorageReading } from "@/api/lib/db/ebs-balance-reader";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { setCorpusIndexRouteModeTx } from "@/api/lib/legal-search/corpus-index-projected-generations";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * What admission must prove: a load starts only under the one source of its
 * adapter, while no active whole generation would take its rows (a partial
 * one built for the jurisdiction may), and with free storage read fresh at
 * the margin over what it projects. Each refusal names what to correct.
 */

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000d01",
);
const OTHER_SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000d02",
);
const ADAPTER = courtListenerImport.key;
const JURISDICTION = courtListenerImport.country;
const DECISIONS = 1000;
const REQUIRED_BYTES = Math.ceil(
  DECISIONS *
    BULK_LOAD_PROJECTED_BYTES_PER_DECISION *
    BULK_LOAD_FREE_STORAGE_MARGIN,
);

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const transact = async <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
  await db.transaction(async (tx) => await run(testTransaction(tx)));

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await db.delete(corpusIndexGenerationRouteModes).where(sql`true`);
  await db.delete(corpusIndexGenerations).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: ADAPTER,
    name: "CourtListener",
  });
});

const register = async (
  generation: "case_law_v11" | "case_law_v13",
  status: "building" | "serving" | "retiring" | "retired",
) => {
  const manifest = CORPUS_INDEX_MANIFESTS[generation];
  await db.insert(corpusIndexGenerations).values({
    family: manifest.family,
    generation,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(manifest),
    status,
  });
};

const eraseOnly = async (generation: string) => {
  const set = await transact(
    async (tx) =>
      await setCorpusIndexRouteModeTx(tx, {
        family: "case_law",
        generation,
        jurisdiction: JURISDICTION,
        mode: "erase-only",
        actor: "operator:bulk-load-test",
        reason: "bulk load of the jurisdiction",
      }),
  );
  if (set.isErr()) {
    panic(`route mode refused: ${set.error.message}`);
  }
};

const freeStorage =
  (reading: RdsFreeStorageReading) =>
  async (): Promise<RdsFreeStorageReading> =>
    await Promise.resolve(reading);

const admit = async (
  overrides: Partial<{
    sourceId: typeof SOURCE_ID;
    adapterKey: string;
    decisions: number;
    reading: RdsFreeStorageReading;
  }> = {},
): Promise<unknown> => {
  const admitted = await admitBulkLoad({
    transact,
    sourceId: overrides.sourceId ?? SOURCE_ID,
    adapterKey: overrides.adapterKey ?? ADAPTER,
    jurisdiction: JURISDICTION,
    decisions: overrides.decisions ?? DECISIONS,
    readFreeStorage: freeStorage(
      overrides.reading ?? { type: "available", freeBytes: REQUIRED_BYTES },
    ),
  });
  return admitted.isErr() ? admitted.error.refusal : admitted.value;
};

test("a load starts with free storage at the margin and no whole generation taking the jurisdiction", async () => {
  // A retired generation and the partial one built for the jurisdiction take nothing from admission.
  await register("case_law_v11", "retired");
  await register("case_law_v13", "building");
  expect(await admit()).toEqual({
    requiredBytes: REQUIRED_BYTES,
    freeBytes: REQUIRED_BYTES,
  });
});

test("an active whole generation that upserts the jurisdiction refuses the load until its route is erase-only", async () => {
  await register("case_law_v11", "serving");
  expect(await admit()).toEqual({
    type: "whole-generation-upserts",
    generations: ["case_law_v11"],
  });
  await eraseOnly("case_law_v11");
  expect(await admit()).toMatchObject({ requiredBytes: REQUIRED_BYTES });
});

test("a building whole generation refuses the load as a serving one does", async () => {
  await register("case_law_v11", "building");
  expect(await admit()).toMatchObject({ type: "whole-generation-upserts" });
});

test("a retiring generation takes erasures only, so it does not refuse the load", async () => {
  await register("case_law_v11", "retiring");
  expect(await admit()).toMatchObject({ requiredBytes: REQUIRED_BYTES });
});

test("a load is refused under any source but the source of its adapter", async () => {
  await db.insert(caseLawSources).values({
    id: OTHER_SOURCE_ID,
    adapterKey: "us-scotus",
    name: "Supreme Court",
  });
  // Another registered source: a load under it would land beside the adapter's rows.
  expect(await admit({ sourceId: OTHER_SOURCE_ID })).toEqual({
    type: "source-mismatch",
  });
  await db.delete(caseLawSources).where(sql`adapter_key = ${ADAPTER}`);
  expect(await admit()).toEqual({ type: "source-mismatch" });
});

test("an adapter the online path also identifies by stated ECLI, attachment or alias is refused", async () => {
  // Slovak courts state ECLIs that name decisions; the insolvency register
  // attaches its records to decisions another source holds; the Czech
  // Constitutional Court's records carry publisher id aliases.
  for (const adapterKey of ["sk-courts", "cz-isir", "cz-us"]) {
    // db-await-in-loop: three cases, each its own admission.
    expect(await admit({ adapterKey })).toEqual({
      type: "identity-unsupported",
    });
  }
});

test("a count of decisions that is no count is a caller's error, not an admission", async () => {
  for (const decisions of [Number.NaN, -1, 1.5]) {
    // db-await-in-loop: three cases, each its own admission.
    expect(String(await rejectionOf(admit({ decisions })))).toContain(
      "A load inserts a count of decisions",
    );
  }
});

test("free storage below the margin, or not read fresh, refuses the load", async () => {
  expect(
    await admit({
      reading: { type: "available", freeBytes: REQUIRED_BYTES - 1 },
    }),
  ).toEqual({
    type: "storage-short",
    freeBytes: REQUIRED_BYTES - 1,
    requiredBytes: REQUIRED_BYTES,
  });
  expect(
    await admit({ reading: { type: "unavailable", reason: "stale-sample" } }),
  ).toEqual({ type: "storage-unread", reason: "stale-sample" });
});
