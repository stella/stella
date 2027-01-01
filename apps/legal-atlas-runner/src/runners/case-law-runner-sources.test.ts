import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  ADAPTER_MANIFESTS,
  ADAPTER_SCHEDULE,
  adapterHasStoredRawReader,
  readAdapterActivation,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import {
  runCaseLawIngest,
  selectCaseLawRunnerSources,
  storedRawReaderRefusal,
} from "./case-law-runner-sources";

const adapters = Object.values(ADAPTER_MANIFESTS);
const czech = ADAPTER_KEYS.CZ_NS_SBIRKA;
const italian = ADAPTER_KEYS.IT_CONSTITUTIONAL;
const captureOutput = () => {
  const errors: string[] = [];
  const output: string[] = [];
  return {
    errors,
    output,
    writeErr: async (message: string) =>
      await Promise.resolve(errors.push(message)),
    writeOut: async (message: string) =>
      await Promise.resolve(output.push(message)),
  };
};

test("activation permits explicit cycles and disablement always wins", () => {
  for (const adapter of adapters) {
    const select = (env: Record<string, string>) =>
      selectCaseLawRunnerSources({
        adapters,
        ...readAdapterActivation(env),
        filterKey: adapter.key,
      });
    const expectedActive = adapterHasStoredRawReader(adapter.key)
      ? "manual"
      : "no-stored-raw-reader";
    expect(select({}).type).toBe(
      "runnerActivation" in adapter ? "unknown" : expectedActive,
    );
    const enabled = { OPT_IN_ADAPTERS: adapter.key };
    expect(select(enabled)).toMatchObject(
      adapterHasStoredRawReader(adapter.key)
        ? { type: "manual", source: { key: adapter.key } }
        : { type: "no-stored-raw-reader", key: adapter.key },
    );
    expect(select({ ...enabled, DISABLED_ADAPTERS: adapter.key }).type).toBe(
      "unknown",
    );
  }
});

test("an idle runner with only the opted-in Italian archive has no publisher work", () => {
  const key = ADAPTER_KEYS.IT_CONSTITUTIONAL;
  const options = {
    adapters: [ADAPTER_MANIFESTS[key]],
    ...readAdapterActivation({ OPT_IN_ADAPTERS: key }),
  };
  expect(
    selectCaseLawRunnerSources({ ...options, filterKey: undefined }),
  ).toEqual({
    type: "daemon",
    cycles: [],
    reconciliation: [],
    publisherTotals: [],
  });
  expect(
    selectCaseLawRunnerSources({ ...options, filterKey: key }),
  ).toMatchObject({ type: "manual", source: { key } });
});

test("the Czech collection keeps maintenance while the opted-in Italian archive stays manual", () => {
  const disabled = ADAPTER_KEYS.AT_VWGH;
  const source = { adapterKey: czech, name: ADAPTER_MANIFESTS[czech].name };
  const selection = selectCaseLawRunnerSources({
    adapters: [
      ADAPTER_MANIFESTS[czech],
      ADAPTER_MANIFESTS[italian],
      ADAPTER_MANIFESTS[disabled],
    ],
    ...readAdapterActivation({
      OPT_IN_ADAPTERS: italian,
      DISABLED_ADAPTERS: disabled,
    }),
    filterKey: undefined,
  });
  expect(selection).toEqual({
    type: "daemon",
    cycles: [],
    reconciliation: [source],
    publisherTotals: [source],
  });
});

test("adding the archive preserves every other active adapter's daemon operations", () => {
  const selection = selectCaseLawRunnerSources({
    adapters,
    ...readAdapterActivation({
      OPT_IN_ADAPTERS: adapters.map(({ key }) => key).join(","),
    }),
    filterKey: undefined,
  });
  const runnable = adapters.filter(({ key }) => adapterHasStoredRawReader(key));
  const maintenance = runnable
    .filter(({ key }) => key !== italian)
    .map(({ key: adapterKey, name }) => ({ adapterKey, name }));
  expect(selection).toEqual({
    type: "daemon",
    cycles: runnable
      .filter(({ schedule }) => schedule === ADAPTER_SCHEDULE.STANDING)
      .map(({ key: adapterKey, name }) => ({ adapterKey, name })),
    reconciliation: maintenance,
    publisherTotals: maintenance,
    refusedWithoutStoredRawReader: [ADAPTER_KEYS.AT_FINDOK],
  });
});

test.each([
  { name: "Sbírka", active: [czech] },
  { name: "Sbírka and opted-in Italy", active: [czech, italian] },
  { name: "opted-in Italy", active: [italian] },
])(
  "startup stops before loading any worker with only $name enabled",
  async ({ active }) => {
    const enabled = new Set<string>(active);
    const activation = readAdapterActivation({
      DISABLED_ADAPTERS: adapters
        .filter(({ key }) => !enabled.has(key))
        .map(({ key }) => key)
        .join(","),
      OPT_IN_ADAPTERS: enabled.has(italian) ? italian : "",
    });
    let starts = 0;
    const streams = captureOutput();
    const code = await runCaseLawIngest([], {
      ...streams,
      activation,
      start: async () => {
        starts++;
        return await Promise.resolve(0);
      },
    });
    expect(streams.errors).toHaveLength(1);
    expect(code).toBe(1);
    expect(starts).toBe(0);
  },
);

test("a standing cycle starts the daemon with Czech maintenance and no Italian polling", async () => {
  const standing = ADAPTER_KEYS.AT_VFGH;
  const activation = readAdapterActivation({
    DISABLED_ADAPTERS: adapters
      .filter(({ key }) => key !== standing && key !== czech && key !== italian)
      .map(({ key }) => key)
      .join(","),
    OPT_IN_ADAPTERS: italian,
  });
  const streams = captureOutput();
  const code = await runCaseLawIngest([], {
    ...streams,
    activation,
    start: async (selection) => {
      if (selection.type !== "daemon") {
        return await Promise.resolve(1);
      }
      expect(selection.cycles.map((row) => row.adapterKey)).toEqual([standing]);
      for (const sweep of [
        selection.reconciliation,
        selection.publisherTotals,
      ]) {
        expect(new Set(sweep.map((row) => row.adapterKey))).toEqual(
          new Set([standing, czech]),
        );
      }
      return await Promise.resolve(0);
    },
  });
  expect(streams.errors).toEqual([]);
  expect(streams.output).toHaveLength(1);
  expect(code).toBe(0);
});

test("the load command refuses a source without a stored-raw reader by name", async () => {
  let starts = 0;
  const streams = captureOutput();
  const code = await runCaseLawIngest([ADAPTER_KEYS.AT_FINDOK], {
    ...streams,
    activation: readAdapterActivation({}),
    start: async () => {
      starts++;
      return await Promise.resolve(0);
    },
  });
  expect(code).toBe(1);
  expect(starts).toBe(0);
  expect(streams.errors).toEqual([
    storedRawReaderRefusal(ADAPTER_KEYS.AT_FINDOK),
  ]);

  // Daemon mode also refuses to start when the only active source lacks a reader.
  const daemonStreams = captureOutput();
  const onlyFindok = readAdapterActivation({
    DISABLED_ADAPTERS: adapters
      .filter(({ key }) => key !== ADAPTER_KEYS.AT_FINDOK)
      .map(({ key }) => key)
      .join(","),
  });
  const daemonCode = await runCaseLawIngest([], {
    ...daemonStreams,
    activation: onlyFindok,
    start: async () => {
      starts++;
      return await Promise.resolve(0);
    },
  });
  expect(daemonCode).toBe(1);
  expect(starts).toBe(0);
  expect(daemonStreams.errors.at(0)).toBe(
    storedRawReaderRefusal(ADAPTER_KEYS.AT_FINDOK),
  );

  // Real CLI invocation stops before loading database or storage configuration.
  const cli = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      fileURLToPath(new URL("../index.ts", import.meta.url)),
      "run",
      "case-law-ingest",
      ADAPTER_KEYS.AT_FINDOK,
    ],
    env: { PATH: process.env["PATH"] ?? "" },
    stderr: "pipe",
    stdout: "pipe",
  });
  expect(cli.exitCode).toBe(1);
  expect(cli.stderr.toString().trim()).toBe(
    storedRawReaderRefusal(ADAPTER_KEYS.AT_FINDOK),
  );
});
