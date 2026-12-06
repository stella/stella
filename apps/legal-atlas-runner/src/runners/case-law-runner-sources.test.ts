import { expect, test } from "bun:test";

import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import { selectCaseLawRunnerSources } from "./case-law-runner-sources";

test("registered HUDOC requires explicit runner activation and honors operator disablement", () => {
  const adapters = Object.values(ADAPTER_MANIFESTS);
  const allKeys = adapters.map(({ key }) => key);
  const hudoc = ADAPTER_KEYS.COE_ECHR;
  expect(allKeys).toContain(hudoc);

  const selectedKeys = (
    optInAdapters: ReadonlySet<string>,
    disabledAdapters: ReadonlySet<string>,
  ) =>
    selectCaseLawRunnerSources({
      adapters,
      disabledAdapters,
      optInAdapters,
    }).map(({ adapterKey }) => adapterKey);
  const existing = allKeys.filter((key) => key !== hudoc);
  expect(selectedKeys(new Set(), new Set())).toEqual(existing);
  expect(selectedKeys(new Set([hudoc]), new Set())).toEqual(allKeys);
  expect(selectedKeys(new Set([hudoc]), new Set([hudoc]))).toEqual(existing);
});
