import { panic, Result } from "better-result";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { createTestClock } from "@stll/test-kit";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources, relations } from "@/api/db/schema";
import {
  type EcjCelexVariant,
  ecjListingIdentity,
  euEcjAdapter,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { selectHeldIdentityKeys } from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  fenceCaseLawSourceTransactions,
  withTipAttemptJournal,
  writtenForTipSettlement,
} from "@/api/scripts/eu-ecj-maintenance/journal";
import { runTipWindow } from "@/api/scripts/eu-ecj-maintenance/tip";
import { TEST_PUBLISHER_READ } from "@/api/tests/helpers/publisher-read-evidence";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const english = { celex: "62021CJ0128", language: "EN" } as const;
const french = { celex: "62021CJ0128", language: "FR" } as const;
const clock = createTestClock();
const recorded = async (language: "en" | "fr") => {
  const name =
    language === "en" ? "cellar-item.html.gz" : "cellar-item-fr.html.gz";
  const raw = Bun.gunzipSync(
    await Bun.file(new URL(`__fixtures__/${name}`, import.meta.url)).bytes(),
  );
  const adapter =
    euEcjAdapter.reparseStoredRaw ?? panic("EU stored parser must exist");
  const parsed = await adapter({
    raw,
    contentType: "application/xhtml+xml; stella-storage=verbatim",
    sourceDocumentId: `62021CJ0128:${language}`,
    caseNumber: "C-128/21",
    language,
    court: "Court of Justice",
    ecli: "ECLI:EU:C:2024:49",
    decisionDate: "2024-01-18",
    decisionType: "judgment",
    sourceUrl: null,
    documentUrl: null,
    metadata: { celex: "62021CJ0128" },
  });
  if (parsed.type !== "parsed") {
    return panic("The recorded decision must parse");
  }
  expect(parsed.result.plainTextOutcome.type).toBe("accepted");
  // Exercise the ingestion writer with the retained text in the local test DB.
  // This fixture does not need the production raw-object transport.
  return { ...parsed.result, sourceRaw: undefined, sourceRawBytes: undefined };
};

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;

// timeout: The full case-law schema has to migrate in the isolated database.
beforeEach(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
    scopedDb = async (callback) =>
      await db.transaction(async (tx) => await callback(asTestRaw(tx)));
  },
  { timeout: 120_000 },
);

afterEach(async () => {
  await client.close();
});

const corpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    putPacks: () => panic("The test should not transfer corpus packs"),
  },
} satisfies CaseLawCorpusDependencies;

test("settles a committed write after cancellation and records the held skip", async () => {
  const [source] = await db
    .insert(caseLawSources)
    .values({
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      name: "Court of Justice of the EU",
    })
    .returning({ id: caseLawSources.id });
  if (source === undefined) {
    panic("The fixture source must exist");
  }

  const operation = new AbortController();
  const scope = {
    window: { dateFrom: "2024-01-18", dateTo: "2024-01-18" },
    maxVariants: 2,
    signal: operation.signal,
    list: async () => [english, french],
    held: async (variants: readonly EcjCelexVariant[]) =>
      await selectHeldIdentityKeys(scopedDb, {
        sourceId: source.id,
        requireDetail: true,
        identities: variants.map(ecjListingIdentity),
      }),
  };
  const plan = await runTipWindow({ ...scope, mode: "plan" });
  if (plan.type !== "planned") {
    panic("Both fixture listing reads must agree");
  }
  expect(plan.plan.candidates).toEqual([english, french]);

  const records: unknown[] = [];
  const append = async (record: unknown) => {
    records.push(record);
  };
  const enDecision = await recorded("en");
  const frDecision = await recorded("fr");
  const stored = await withCaseLawSourceIngestionLease(
    { scopedDb, sourceId: source.id },
    async (lease) => {
      const allocateObservationOrder = async () =>
        await allocateSourceObservationOrder({
          scopedDb,
          sourceId: source.id,
          leaseToken: lease.leaseToken,
        });
      const heldSeed = await processDecision({
        publisherRead: TEST_PUBLISHER_READ,
        input: enDecision,
        sourceId: source.id,
        scopedDb,
        observationOrder: await allocateObservationOrder(),
        observedAt: new Date(clock.now()),
        corpus,
      });
      expect(heldSeed.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);

      const interruptAfterCommit: ScopedDb = async (callback) => {
        const value = await scopedDb(callback);
        if (!operation.signal.aborted) {
          const persisted = await db
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(
              and(
                eq(caseLawDecisions.sourceId, source.id),
                eq(caseLawDecisions.sourceDocumentId, "62021CJ0128:fr"),
              ),
            );
          if (persisted.length === 1) {
            operation.abort(
              new DOMException(
                "Test cancellation after row commit",
                "AbortError",
              ),
            );
          }
        }
        return value;
      };
      const execution = await Result.tryPromise(
        async () =>
          await withTipAttemptJournal({
            journal: append,
            readWritten: writtenForTipSettlement(scopedDb, lease),
            ingest: async (_variant, identifyWrite) => {
              await lease.beforeDatabaseMark();
              const observationOrder = await allocateObservationOrder();
              identifyWrite(observationOrder);
              const written = await processDecision({
                publisherRead: TEST_PUBLISHER_READ,
                input: frDecision,
                sourceId: source.id,
                scopedDb: fenceCaseLawSourceTransactions(
                  interruptAfterCommit,
                  lease,
                ),
                observationOrder,
                observedAt: new Date(clock.now()),
                corpus,
                signal: operation.signal,
              });
              if (written.isErr()) {
                throw written.error;
              }
              return { type: "processed" };
            },
            work: async (ingest) =>
              await runTipWindow({
                ...scope,
                mode: "apply",
                plan: plan.plan,
                ingest,
                recordProof: async (reading, digest, listed) =>
                  await append({
                    type: "proof-reading",
                    reading,
                    digest,
                    listed,
                  }),
                recordHeld: async (variants) =>
                  await append({ type: "skipped-held", variants }),
              }),
          }),
      );
      expect(execution.isErr()).toBe(true);
      expect(operation.signal.aborted).toBe(true);
      expect(records).toContainEqual({
        type: "skipped-held",
        variants: [english],
      });
      expect(records).not.toContainEqual(
        expect.objectContaining({ type: "intent", variant: english }),
      );
      expect(records).toContainEqual(
        expect.objectContaining({ type: "intent", variant: french }),
      );
      expect(records.at(-1)).toMatchObject({
        type: "settled",
        variant: french,
        outcome: { type: "written" },
      });
      return await scope.held([english, french]);
    },
  );
  expect(stored).toEqual(
    new Set(["document:62021CJ0128:en", "document:62021CJ0128:fr"]),
  );
});

test("cannot commit a fixture decision after another writer takes over the source lease", async () => {
  const [source] = await db
    .insert(caseLawSources)
    .values({
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      name: "EU Court takeover fixture",
    })
    .returning({ id: caseLawSources.id });
  if (source === undefined) {
    panic("The fixture source must exist");
  }
  const decision = await recorded("en");
  const run = await withCaseLawSourceIngestionLease(
    { scopedDb, sourceId: source.id },
    async (lease) => {
      expect(
        await selectHeldIdentityKeys(scopedDb, {
          sourceId: source.id,
          requireDetail: true,
          identities: [ecjListingIdentity(english)],
        }),
      ).toEqual(new Set());
      const order = await allocateSourceObservationOrder({
        scopedDb,
        sourceId: source.id,
        leaseToken: lease.leaseToken,
      });
      await lease.release();
      const takeover = await withCaseLawSourceIngestionLease(
        { scopedDb, sourceId: source.id },
        async (replacement) => {
          expect(replacement.leaseToken).not.toBe(lease.leaseToken);
          const attempt = await Result.tryPromise(
            async () =>
              await processDecision({
                publisherRead: TEST_PUBLISHER_READ,
                input: decision,
                sourceId: source.id,
                scopedDb: fenceCaseLawSourceTransactions(scopedDb, lease),
                observationOrder: order,
                observedAt: new Date(clock.now()),
                corpus,
              }),
          );
          if (attempt.isOk()) {
            expect(attempt.value.isErr()).toBe(true);
          }
          const rows = await db
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.sourceId, source.id));
          expect(rows).toEqual([]);
          return true;
        },
      );
      return takeover;
    },
  );
  expect(run).toBe(true);
});
