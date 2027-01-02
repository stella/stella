import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  ADAPTER_MANIFESTS,
  ADAPTER_SCHEDULE,
  adapterHasStoredRawReader,
  isAdapterActive,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { SourceAdapter } from "@stll/case-law-ingestion-core/ingestion-types";

import { LEGAL_ATLAS_RUNNER_ENV } from "../env";
import {
  type CaseLawLoadGuardEnv,
  type CaseLawLoadModeConfig,
  parseMaxDecisions,
  resolveCaseLawLoadMode,
} from "../load-guards";

type RunnerSourceOptions = {
  adapters: readonly Pick<SourceAdapter, "key" | "name">[];
  disabledAdapters: ReadonlySet<string>;
  optInAdapters: ReadonlySet<string>;
  filterKey: string | undefined;
};

export const storedRawReaderRefusal = (adapterKey: string): string =>
  `Refused to load ${adapterKey}: adapter has no stored-raw reader (reparseStoredRaw).`;

/** Activation admits a source. Each daemon operation applies its own schedule. */
export const selectCaseLawRunnerSources = ({
  adapters,
  disabledAdapters,
  optInAdapters,
  filterKey,
}: RunnerSourceOptions) => {
  const active = adapters.filter(({ key }) =>
    isAdapterActive(key, { disabledAdapters, optInAdapters }),
  );
  if (filterKey) {
    const source = active.find(({ key }) => key === filterKey);
    if (!source) {
      return {
        type: "unknown",
        key: filterKey,
        validKeys: active
          .map(({ key }) => key)
          .filter((key) => adapterHasStoredRawReader(key)),
      } as const;
    }
    return adapterHasStoredRawReader(source.key)
      ? ({ type: "manual", source } as const)
      : ({ type: "no-stored-raw-reader", key: source.key } as const);
  }
  const refusedWithoutStoredRawReader = active
    .filter(({ key }) => !adapterHasStoredRawReader(key))
    .map(({ key }) => key);
  const sources = active
    .filter(({ key }) => adapterHasStoredRawReader(key))
    .map(({ key: adapterKey, name }) => ({
      adapterKey,
      name,
    }));
  const maintenanceSources = (
    operation: "reconciliation" | "publisherTotals",
  ) =>
    sources.filter(({ adapterKey }) => {
      const manifest = ADAPTER_MANIFESTS[adapterKey];
      const schedule =
        "maintenanceSchedule" in manifest
          ? manifest.maintenanceSchedule[operation]
          : ADAPTER_SCHEDULE.STANDING;
      return schedule === ADAPTER_SCHEDULE.STANDING;
    });
  return {
    type: "daemon",
    cycles: sources.filter(
      ({ adapterKey }) =>
        ADAPTER_MANIFESTS[adapterKey].schedule === ADAPTER_SCHEDULE.STANDING,
    ),
    reconciliation: maintenanceSources("reconciliation"),
    publisherTotals: maintenanceSources("publisherTotals"),
    ...(refusedWithoutStoredRawReader.length === 0
      ? {}
      : { refusedWithoutStoredRawReader }),
  } as const;
};

export type RunnableSelection = Exclude<
  ReturnType<typeof selectCaseLawRunnerSources>,
  { type: "unknown" } | { type: "no-stored-raw-reader" }
>;

export type RunSelectedCaseLawSourcesOptions = {
  maxPages?: number | undefined;
  maxDecisions?: number | undefined;
  loadMode?: CaseLawLoadModeConfig | undefined;
  writeErr?: ((text: string) => Promise<number>) | undefined;
};

const startWorker = async (
  selection: RunnableSelection,
  options: RunSelectedCaseLawSourcesOptions,
) => {
  const { runSelectedCaseLawSources } = await import("./case-law-ingest.js");
  return await runSelectedCaseLawSources(selection, options);
};

type StartupOptions = {
  writeErr: (text: string) => Promise<number>;
  writeOut: (text: string) => Promise<number>;
  activation?: typeof LEGAL_ATLAS_RUNNER_ENV.adapterActivation;
  loadGuardEnv?: CaseLawLoadGuardEnv | undefined;
  start?: typeof startWorker;
};

type IngestCliArgs = {
  filterKey: string | undefined;
  maxPages: number | undefined;
  maxDecisions: number | undefined;
};

const parseIngestArgs = async (
  argv: readonly string[],
  writeErr: StartupOptions["writeErr"],
): Promise<IngestCliArgs | null> => {
  const args: IngestCliArgs = {
    filterKey: undefined,
    maxPages: undefined,
    maxDecisions: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--max-pages" || arg === "--max-decisions") {
      const parsed = parseIntegerToken(argv[i + 1], { min: 1 });
      if (parsed.isErr()) {
        await writeErr(`${arg} requires a positive integer`);
        return null;
      }
      if (arg === "--max-pages") {
        args.maxPages = parsed.value;
      } else {
        args.maxDecisions = parsed.value;
      }
      i += 1;
      continue;
    }
    if (arg?.startsWith("--max-decisions=")) {
      const parsed = parseMaxDecisions(arg.slice("--max-decisions=".length));
      if (parsed.isErr()) {
        await writeErr(parsed.error);
        return null;
      }
      args.maxDecisions = parsed.value;
      continue;
    }
    if (arg === "--run-id" || arg === "--min-free-storage-gib") {
      if (argv[i + 1] === undefined) {
        await writeErr(`${arg} requires a non-empty value`);
        return null;
      }
      i += 1;
      continue;
    }
    if (
      arg !== undefined &&
      (arg.startsWith("--run-id=") || arg.startsWith("--min-free-storage-gib="))
    ) {
      continue;
    }
    if (arg !== undefined && !arg.startsWith("--") && !args.filterKey) {
      args.filterKey = arg;
      continue;
    }
    await writeErr(`Unknown option: ${arg ?? "(missing)"}`);
    return null;
  }
  return args;
};

export const runCaseLawIngest = async (
  argv: readonly string[],
  {
    writeOut,
    writeErr,
    activation = LEGAL_ATLAS_RUNNER_ENV.adapterActivation,
    loadGuardEnv = {
      onlySourcesRaw: LEGAL_ATLAS_RUNNER_ENV.caseLawOnlySources,
      ingestRunIdRaw: LEGAL_ATLAS_RUNNER_ENV.caseLawIngestRunId,
      minFreeStorageGibRaw: LEGAL_ATLAS_RUNNER_ENV.caseLawMinFreeStorageGib,
      expectedLoginRaw: LEGAL_ATLAS_RUNNER_ENV.caseLawLoadLogin,
    },
    start = startWorker,
  }: StartupOptions,
): Promise<number> => {
  // 1. Complete load-mode + source-list check before source selection or DB imports.
  const loadModeResolution = resolveCaseLawLoadMode(argv, loadGuardEnv);
  if (loadModeResolution.type === "refused") {
    await writeErr(loadModeResolution.reason);
    return 64;
  }
  const loadMode =
    loadModeResolution.type === "load" ? loadModeResolution.config : undefined;

  const parsed = await parseIngestArgs(argv, writeErr);
  if (parsed === null) {
    return 64;
  }
  const { filterKey, maxPages, maxDecisions } = parsed;

  if ((maxPages !== undefined || maxDecisions !== undefined) && !filterKey) {
    await writeErr(
      "--max-pages/--max-decisions require an adapter key (bounded sample runs are single-adapter)",
    );
    return 64;
  }

  if (activation.disabledAdapters.size) {
    await writeOut(
      `Disabled adapters: ${[...activation.disabledAdapters].join(", ")}`,
    );
  }
  // 2. Source selection and stored-raw reader refusal before importing the worker.
  const selection = selectCaseLawRunnerSources({
    adapters: Object.values(ADAPTER_KEYS).map((key) => ADAPTER_MANIFESTS[key]),
    ...activation,
    filterKey,
  });
  switch (selection.type) {
    case "unknown":
      await writeErr(
        `Unknown adapter: ${selection.key}. ` +
          `Valid keys: ${selection.validKeys.join(", ")}`,
      );
      return 1;
    case "no-stored-raw-reader":
      await writeErr(storedRawReaderRefusal(selection.key));
      return 1;
    case "manual":
      return await start(selection, {
        maxPages,
        maxDecisions,
        ...(loadMode === undefined ? {} : { loadMode }),
        writeErr,
      });
    case "daemon":
      for (const key of selection.refusedWithoutStoredRawReader ?? []) {
        await writeErr(storedRawReaderRefusal(key));
      }
      // Maintenance can accompany a scheduled cycle, never start a daemon on its own.
      if (selection.cycles.length === 0) {
        await writeErr(
          "No standing adapters enabled. Check DISABLED_ADAPTERS env var.",
        );
        return 1;
      }
      return await start(selection, {
        maxPages,
        maxDecisions,
        writeErr,
      });
    default:
      selection satisfies never;
      return panic("Unhandled case-law runner mode");
  }
};
