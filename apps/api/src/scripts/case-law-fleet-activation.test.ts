import { Result } from "better-result";
import { expect, mock, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { plTkAdapter } from "@stll/case-law-adapters/pl-tk";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { readAdapterActivation } from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { rejectionOf } from "@stll/property-testing/rejection";

import { coeEchrAdapter } from "@/api/handlers/case-law/ingestion/adapters/coe-echr";
import { czIsirAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-isir";
import {
  checkAdapterHealth,
  checkAllAdapters,
} from "@/api/handlers/case-law/ingestion/adapters/health-check";
import { pollActiveSourceTotals } from "@/api/handlers/case-law/ingestion/source-totals";
import { getSourceTotal } from "@/api/scripts/adapter-health-publisher";
import {
  fixtureRefreshKeys,
  updateAdapter,
} from "@/api/tests/case-law/update-adapter-fixtures";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const key = ADAPTER_KEYS.COE_ECHR;
const activation = readAdapterActivation({});
const legacy = ADAPTER_KEYS.PL_TK;
const legacyDisabled = readAdapterActivation({ DISABLED_ADAPTERS: legacy });

test("standalone fleet health still checks legacy publishers disabled for the runner", async () => {
  const refusal = new AdapterFetchError({
    message: "Fixture refusal",
    adapterKey: legacy,
    cursor: null,
  });
  const fetchPage = mock(async () => Result.err(refusal));
  const loadAdapter = mock(async (adapterKey: string) =>
    adapterKey === legacy ? { ...plTkAdapter, fetchPage } : undefined,
  );
  const report = await checkAllAdapters({
    publisherGate: getPublisherRequestGate(),
    timeoutMs: HAPPY_PATH_TIMEOUT_MS,
    activation: legacyDisabled,
    loadAdapter,
  });
  expect(report.find((entry) => entry.key === legacy)?.error).toBe(refusal);
  expect(fetchPage).toHaveBeenCalledTimes(1);
});

test("database-backed health still reads counts for legacy publishers disabled for the runner", async () => {
  const getTotalCount = spyOn(plTkAdapter, "getTotalCount").mockImplementation(
    async () => ({
      type: "count",
      total: 17,
      basis: "publisher-stated",
    }),
  );
  try {
    expect(
      await getSourceTotal(legacy, {
        publisherGate: getPublisherRequestGate(),
        activation: legacyDisabled,
      }),
    ).toEqual({
      status: "ok",
      total: 17,
    });
    expect(getTotalCount).toHaveBeenCalledTimes(1);
  } finally {
    getTotalCount.mockRestore();
  }
});

test("fixture refresh still selects and contacts legacy publishers disabled for the runner", async () => {
  const refusal = new AdapterFetchError({
    message: "Fixture refusal",
    adapterKey: legacy,
    cursor: null,
  });
  const fetchPage = spyOn(plTkAdapter, "fetchPage").mockImplementation(
    async () => Result.err(refusal),
  );
  try {
    expect(fixtureRefreshKeys(undefined, legacyDisabled)).toContain(legacy);
    expect(fixtureRefreshKeys(legacy, legacyDisabled)).toEqual([legacy]);
    expect(await updateAdapter(legacy, legacyDisabled)).toEqual({
      error: refusal,
    });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  } finally {
    fetchPage.mockRestore();
  }
});

test("the fleet totals executable polls legacy publishers disabled for the runner", async () => {
  const poll = mock(async (adapterKey: string) => adapterKey);
  expect(
    await pollActiveSourceTotals([legacy, key], poll, legacyDisabled),
  ).toEqual([legacy]);
  expect(poll.mock.calls).toEqual([[legacy]]);
});

test("the fleet totals sweep stops dispatching at a synchronous poll failure", async () => {
  const failure = new AdapterFetchError({
    message: "Publisher poll could not start",
    adapterKey: legacy,
    cursor: null,
  });
  const poll = mock((_adapterKey: string): never => {
    throw failure;
  });
  expect(
    await rejectionOf(
      pollActiveSourceTotals([legacy, ADAPTER_KEYS.CZ_NS], poll, activation),
    ),
  ).toBe(failure);
  expect(poll.mock.calls).toEqual([[legacy]]);
});

test.each(["--poll", "--census"])(
  "explicit %s accepts legacy publishers disabled for the runner",
  (mode) => {
    const child = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--no-env-file",
        fileURLToPath(new URL("case-law-source-total.ts", import.meta.url)),
        mode,
        "--adapter",
        legacy,
        "--as-of",
        "2026-02-31",
      ],
      env: { ...process.env, DISABLED_ADAPTERS: legacy },
      stderr: "pipe",
    });
    expect(child.exitCode).toBe(1);
    expect(child.stderr.toString()).toContain(
      "--as-of must be a bare ISO calendar date",
    );
  },
);

test("fixture refresh reports an unknown target and lists available legacy publishers", () => {
  const target = "unregistered-publisher";
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      fileURLToPath(
        new URL(
          "../tests/case-law/update-adapter-fixtures.ts",
          import.meta.url,
        ),
      ),
      "--adapter",
      target,
    ],
    env: { ...process.env, DISABLED_ADAPTERS: legacy, OPT_IN_ADAPTERS: "" },
    stderr: "pipe",
  });
  expect(child.exitCode).toBe(1);
  const [diagnostic, available] = child.stderr.toString().trim().split("\n");
  expect(diagnostic).toBe(`Unknown adapter: ${target}`);
  expect(available).toContain(legacy);
});

test("standalone fleet health does not request HUDOC by default", async () => {
  const loadAdapter = mock(async (adapterKey: string) =>
    adapterKey === key ? coeEchrAdapter : undefined,
  );
  const fetchPage = spyOn(coeEchrAdapter, "fetchPage").mockImplementation(
    async () =>
      Result.err(
        new AdapterFetchError({
          message: "Fixture refusal",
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
      loadAdapter,
    });
    expect(report.map((entry) => entry.key)).not.toContain(key);
    expect(loadAdapter).not.toHaveBeenCalledWith(key);
    expect(fetchPage).not.toHaveBeenCalled();
  } finally {
    fetchPage.mockRestore();
  }
});

test("database-backed health leaves the remote count absent for inactive HUDOC", async () => {
  const getTotalCount = spyOn(
    coeEchrAdapter,
    "getTotalCount",
  ).mockImplementation(async () => ({ type: "no-count-endpoint" }));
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

test("fixture refresh omits inactive HUDOC from fleet enumeration and direct refresh", async () => {
  const fetchPage = spyOn(coeEchrAdapter, "fetchPage").mockImplementation(
    async () =>
      Result.err(
        new AdapterFetchError({
          message: "Fixture refusal",
          adapterKey: key,
          cursor: null,
        }),
      ),
  );
  try {
    expect(fixtureRefreshKeys(undefined, activation)).not.toContain(key);
    expect(fixtureRefreshKeys(key, activation)).toEqual([]);
    expect(await updateAdapter(key, activation)).toEqual({
      error: `Adapter is inactive: ${key}`,
    });
    expect(fetchPage).not.toHaveBeenCalled();
  } finally {
    fetchPage.mockRestore();
  }
});

test("the fleet totals executable does not request HUDOC by default", async () => {
  const czech = ADAPTER_KEYS.CZ_NSS;
  const poll = mock(async (adapterKey: string) => adapterKey);
  expect(await pollActiveSourceTotals([czech, key], poll, activation)).toEqual([
    czech,
  ]);
  expect(poll.mock.calls).toEqual([[czech]]);
});

test("fleet health and fixture refresh never read an adapter with source controls", async () => {
  const isir = ADAPTER_KEYS.CZ_ISIR;
  const loadAdapter = mock(async (adapterKey: string) =>
    adapterKey === isir ? czIsirAdapter : undefined,
  );
  const fetchPage = spyOn(czIsirAdapter, "fetchPage");
  try {
    const report = await checkAllAdapters({
      publisherGate: getPublisherRequestGate(),
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      activation,
      loadAdapter,
    });
    expect(report.map((entry) => entry.key)).not.toContain(isir);
    expect(loadAdapter).not.toHaveBeenCalledWith(isir);
    expect(fixtureRefreshKeys(undefined, activation)).not.toContain(isir);

    const direct = await checkAdapterHealth(czIsirAdapter, {
      publisherGate: getPublisherRequestGate(),
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      activation,
    });
    expect(direct.status).toBe("down");
    expect(await updateAdapter(isir, activation)).toHaveProperty("error");
    expect(fetchPage).not.toHaveBeenCalled();
  } finally {
    fetchPage.mockRestore();
  }
});
