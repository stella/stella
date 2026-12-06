import { isAdapterActive } from "@stll/case-law-ingestion-core/adapter-manifest";
import type { SourceAdapter } from "@stll/case-law-ingestion-core/ingestion-types";

type RunnerSourceOptions = {
  adapters: readonly Pick<SourceAdapter, "key" | "name">[];
  disabledAdapters: ReadonlySet<string>;
  optInAdapters: ReadonlySet<string>;
};

export const selectCaseLawRunnerSources = ({
  adapters,
  disabledAdapters,
  optInAdapters,
}: RunnerSourceOptions) =>
  adapters
    .filter(({ key }) =>
      isAdapterActive(key, { disabledAdapters, optInAdapters }),
    )
    .map(({ key: adapterKey, name }) => ({ adapterKey, name }));
