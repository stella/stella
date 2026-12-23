import { Result } from "better-result";
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { readAdapterActivation } from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { publisherSourceRefusalError } from "@stll/case-law-ingestion-core/publisher-refusal.test-helper";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";

import { caseLawSources, SOURCE_TOTAL_ORIGIN } from "@/api/db/schema";
import * as ingestionEnv from "@/api/env-ingestion";
import { coeEchrAdapter } from "@/api/handlers/case-law/ingestion/adapters/coe-echr";
import {
  checkAdapterHealth,
  checkAllAdapters,
} from "@/api/handlers/case-law/ingestion/adapters/health-check";
import { runListingCensus } from "@/api/handlers/case-law/ingestion/listing-census";
import * as ingestionDatabase from "@/api/lib/case-law-ingestion-db";
import * as maintenanceLane from "@/api/lib/case-law/maintenance-lane";
import { getSourceTotal } from "@/api/scripts/adapter-health-publisher";
import { updateAdapter } from "@/api/tests/case-law/update-adapter-fixtures";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const key = ADAPTER_KEYS.COE_ECHR;
const activation = readAdapterActivation({ OPT_IN_ADAPTERS: key });
const inactive = readAdapterActivation({});
const heldUntil = Date.parse("2099-12-01T00:00:00.000Z");
const censusClock = () => new Date("1959-02-02");
const source = caseLawSourceRow({
  adapterKey: key,
  name: "European Court of Human Rights",
  config: { reconciliationPublisherRefusedUntil: heldUntil },
});
let client: Awaited<ReturnType<typeof createTestPglite>>;
let openDatabase: Mock<typeof ingestionDatabase.getCaseLawIngestionDb>;

// timeout: a cold PGlite corpus snapshot includes the ingestion role grants.
beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  await db.insert(caseLawSources).values(source);
  openDatabase = spyOn(
    ingestionDatabase,
    "getCaseLawIngestionDb",
  ).mockReturnValue(createIngestionRoleScopedDb(db));
}, 120_000);

afterAll(async () => {
  openDatabase.mockRestore();
  await client.close();
});

test("direct health refuses inactive HUDOC before opening an ingestion handle", async () => {
  const fetchPage = spyOn(coeEchrAdapter, "fetchPage").mockImplementation(
    async () =>
      Result.err(
        new AdapterFetchError({
          message: "Probe reached publisher",
          adapterKey: key,
          cursor: null,
        }),
      ),
  );
  openDatabase.mockClear();
  try {
    expect(
      await checkAdapterHealth(coeEchrAdapter, {
        publisherGate: getPublisherRequestGate(),
        activation: inactive,
      }),
    ).toMatchObject({
      status: "down",
      error: { message: expect.stringContaining("inactive") },
    });
    expect(openDatabase).not.toHaveBeenCalled();
    expect(fetchPage).not.toHaveBeenCalled();
  } finally {
    fetchPage.mockRestore();
  }
});

test("direct census refuses inactive HUDOC before reading its plan", async () => {
  const scopedDb = mock(async () => {
    throw new DOMException("Census accessed database", "InvalidStateError");
  });
  const outcome = await runListingCensus({
    publisherGate: getPublisherRequestGate(),
    activation: inactive,
    scopedDb,
    adapter: coeEchrAdapter,
    to: new Date("1959-02-01"),
    now: censusClock(),
    clock: censusClock,
    maxSlices: 1,
    sleep: async () => undefined,
  });
  expect(outcome).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("inactive") },
  });
  expect(scopedDb).not.toHaveBeenCalled();
});

test("standalone fleet health honors a persisted publisher hold", async () => {
  const fetchPage = spyOn(coeEchrAdapter, "fetchPage").mockImplementation(
    async () =>
      Result.err(
        new AdapterFetchError({
          message: "Probe reached publisher",
          adapterKey: key,
          cursor: null,
        }),
      ),
  );
  try {
    const report = await checkAllAdapters({
      publisherGate: getPublisherRequestGate(),
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      activation,
      loadAdapter: async (adapterKey) =>
        adapterKey === key ? coeEchrAdapter : undefined,
    });
    expect(report.find((entry) => entry.key === key)).toMatchObject({
      key,
      status: "down",
      error: { message: expect.stringContaining("publisher hold") },
    });
    expect(fetchPage).not.toHaveBeenCalled();
  } finally {
    fetchPage.mockRestore();
  }
});

test("database-backed health leaves the remote count absent during a persisted publisher hold", async () => {
  const getTotalCount = spyOn(
    coeEchrAdapter,
    "getTotalCount",
  ).mockImplementation(async () => ({
    type: "count",
    total: 17,
    basis: "publisher-stated",
  }));
  try {
    expect(
      await getSourceTotal(key, {
        publisherGate: getPublisherRequestGate(),
        activation,
      }),
    ).toEqual({
      status: "ok",
      total: null,
    });
    expect(getTotalCount).not.toHaveBeenCalled();
  } finally {
    getTotalCount.mockRestore();
  }
});

test("the read-only health report uses HUDOC's recorded total without opening a writer", async () => {
  const db = drizzle({ client });
  const recorded = {
    reportedTotal: 41,
    reportedTotalAsOf: new Date("2026-11-30"),
    reportedTotalOrigin: SOURCE_TOTAL_ORIGIN.LISTING_CENSUS,
  };
  await db
    .update(caseLawSources)
    .set({ ...recorded, config: {} })
    .where(eq(caseLawSources.id, source.id));
  const scopedDb = createIngestionRoleScopedDb(db);
  let reportTransactions = 0;
  const readOnlySession = spyOn(
    maintenanceLane,
    "openCaseLawReadOnlySession",
  ).mockResolvedValue(
    maintenanceLane.readOnlyHandles({
      rootDb: {
        transaction: async (work) => {
          reportTransactions += 1;
          return await scopedDb(work);
        },
        execute: async () => [],
      },
      ingestionDb: scopedDb,
    }),
  );
  const configuredActivation = spyOn(
    ingestionEnv,
    "readIngestionAdapterActivation",
  ).mockReturnValue(activation);
  const getTotalCount = spyOn(
    coeEchrAdapter,
    "getTotalCount",
  ).mockImplementation(async () => ({
    type: "count",
    total: 17,
    basis: "publisher-stated",
  }));
  openDatabase.mockClear();
  try {
    // The report captures its session at import time. Give this test its own
    // module identity even when both report test files share a Bun process.
    const reportModule = "./adapter-health.ts?standalone-publisher-hold";
    const { buildReport } = v.parse(
      v.object({ buildReport: v.function() }),
      await import(reportModule),
    );
    expect(readOnlySession).toHaveBeenCalledTimes(1);
    const scope = { type: "adapter", adapterKey: key } as const;
    expect(
      await buildReport(24, scope, getPublisherRequestGate()),
    ).toMatchObject({
      adapters: [{ adapterKey: key, remoteTotal: recorded.reportedTotal }],
    });
    expect(reportTransactions).toBe(2);
    configuredActivation.mockReturnValue(inactive);
    expect(
      await buildReport(24, scope, getPublisherRequestGate()),
    ).toMatchObject({
      adapters: [{ adapterKey: key, remoteTotal: recorded.reportedTotal }],
    });
    expect(reportTransactions).toBe(4);
    expect(openDatabase).not.toHaveBeenCalled();
    expect(getTotalCount).not.toHaveBeenCalled();
  } finally {
    readOnlySession.mockRestore();
    configuredActivation.mockRestore();
    getTotalCount.mockRestore();
    await db
      .update(caseLawSources)
      .set({
        config: source.config,
        reportedTotal: null,
        reportedTotalAsOf: null,
        reportedTotalOrigin: null,
      })
      .where(eq(caseLawSources.id, source.id));
  }
});

test("fixture refresh honors a persisted publisher hold", async () => {
  const fetchPage = spyOn(coeEchrAdapter, "fetchPage").mockImplementation(
    async () =>
      Result.err(
        new AdapterFetchError({
          message: "Probe reached publisher",
          adapterKey: key,
          cursor: null,
        }),
      ),
  );
  try {
    expect(await updateAdapter(key, activation)).toMatchObject({
      error: { message: expect.stringContaining("publisher hold") },
    });
    expect(fetchPage).not.toHaveBeenCalled();
  } finally {
    fetchPage.mockRestore();
  }
});

test("listing census honors a persisted publisher hold before its first page", async () => {
  const listSlicePage = spyOn(
    coeEchrAdapter.reconciliation,
    "listSlicePage",
  ).mockImplementation(async () => ({
    items: [],
    totalPages: 1,
    publisherCount: 0,
  }));
  try {
    const outcome = await runListingCensus({
      publisherGate: getPublisherRequestGate(),
      activation,
      scopedDb: ingestionDatabase.getCaseLawIngestionDb(),
      adapter: coeEchrAdapter,
      to: new Date("1959-02-01"),
      now: censusClock(),
      clock: censusClock,
      maxSlices: 1,
      sleep: async () => undefined,
    });
    expect(outcome).toMatchObject({
      status: "error",
      error: { message: expect.stringContaining("publisher hold") },
    });
    expect(listSlicePage).not.toHaveBeenCalled();
  } finally {
    listSlicePage.mockRestore();
  }
});

test("listing census rechecks the hold before the next page and records no partial slice", async () => {
  const db = drizzle({ client });
  await db
    .update(caseLawSources)
    .set({ config: {} })
    .where(eq(caseLawSources.id, source.id));
  const listSlicePage = spyOn(
    coeEchrAdapter.reconciliation,
    "listSlicePage",
  ).mockImplementation(async () => {
    await db
      .update(caseLawSources)
      .set({ config: source.config })
      .where(eq(caseLawSources.id, source.id));
    return { items: [], totalPages: 2, publisherCount: 0 };
  });
  try {
    const outcome = await runListingCensus({
      publisherGate: getPublisherRequestGate(),
      activation,
      scopedDb: ingestionDatabase.getCaseLawIngestionDb(),
      adapter: coeEchrAdapter,
      to: new Date("1959-02-01"),
      now: censusClock(),
      clock: censusClock,
      maxSlices: 1,
      sleep: async () => undefined,
    });
    expect(outcome).toMatchObject({
      status: "error",
      error: { message: expect.stringContaining("publisher hold") },
    });
    expect(listSlicePage).toHaveBeenCalledTimes(1);
    const [persisted] = await db
      .select({
        config: caseLawSources.config,
        reportedTotal: caseLawSources.reportedTotal,
      })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, source.id))
      .limit(1);
    expect(persisted).toEqual({ config: source.config, reportedTotal: null });
  } finally {
    listSlicePage.mockRestore();
    await db
      .update(caseLawSources)
      .set({ config: source.config })
      .where(eq(caseLawSources.id, source.id));
  }
});

test("a refusal returned by fleet health prevents the next fixture refresh from contacting HUDOC", async () => {
  const db = drizzle({ client });
  await db
    .update(caseLawSources)
    .set({ config: {} })
    .where(eq(caseLawSources.id, source.id));
  const refusal = await publisherSourceRefusalError({
    adapterKey: key,
    message: "Publisher refused the probe",
  });
  expect(refusal.stopKind).toBe(INGESTION_STOP_KIND.PUBLISHER_REFUSAL);
  const fetchPage = spyOn(coeEchrAdapter, "fetchPage").mockImplementation(
    async () => Result.err(refusal),
  );
  try {
    expect(
      await checkAdapterHealth(coeEchrAdapter, {
        publisherGate: getPublisherRequestGate(),
        activation,
      }),
    ).toMatchObject({
      error: refusal,
    });
    expect(await updateAdapter(key, activation)).toMatchObject({
      error: { message: expect.stringContaining("publisher hold") },
    });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  } finally {
    fetchPage.mockRestore();
    await db
      .update(caseLawSources)
      .set({ config: source.config })
      .where(eq(caseLawSources.id, source.id));
  }
});
