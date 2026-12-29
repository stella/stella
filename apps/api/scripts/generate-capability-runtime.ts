// Embed freshly derived contract data; only the npm package consumes shards.

import { fileURLToPath, pathToFileURL } from "node:url";

import { readRuntimeMode } from "@stll/runtime-mode";

import {
  CAPABILITY_CACHE_EXCLUSIONS,
  CAPABILITY_RUNTIME_INPUTS,
  CAPABILITY_RUNTIME_RECORD,
} from "../../../packages/scripts/src/generated-files";
import { withGeneratedOutputCache } from "../../../packages/scripts/src/generated-output-cache";
import { hasPreparedGeneratedSources } from "../../../packages/scripts/src/prepared-generated-sources";
import { buildCapabilityCatalog } from "./export-capability-catalog";
import { generatedStoreDir } from "./lib/generated-output-store";
import { openModuleSummaryStore } from "./lib/module-summary-store";
import {
  writeCapabilityCatalogRuntime,
  writeCapabilityRuntime,
} from "./lib/write-capability-runtime";

export const generateCapabilityRuntime = async (
  root = new URL("../../../", import.meta.url),
  catalog?: readonly unknown[],
  outputRoot = root,
): Promise<void> =>
  writeCapabilityRuntime(
    catalog ?? (await buildCapabilityCatalog()),
    root,
    outputRoot,
  );

export const generateCapabilityCatalogRuntime = async (
  root = new URL("../../../", import.meta.url),
  catalog?: readonly unknown[],
): Promise<void> =>
  writeCapabilityCatalogRuntime(
    catalog ?? (await buildCapabilityCatalog()),
    root,
  );

if (
  import.meta.main &&
  !hasPreparedGeneratedSources(
    fileURLToPath(new URL("../../../", import.meta.url)),
  )
) {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  await withGeneratedOutputCache({
    root,
    name: "capability-runtime",
    environment: readRuntimeMode().nodeEnv,
    inputs: [...CAPABILITY_RUNTIME_INPUTS, ...CAPABILITY_CACHE_EXCLUSIONS],
    outputs: ["apps/api/src/mcp/generated/**/*.ts"],
    record: CAPABILITY_RUNTIME_RECORD,
    generateInto: async (outputRoot) => {
      const summaries = openModuleSummaryStore({
        directory: generatedStoreDir("module-summaries"),
      });
      const catalog = await buildCapabilityCatalog(summaries);
      await generateCapabilityRuntime(
        undefined,
        catalog,
        pathToFileURL(`${outputRoot}/`),
      );
      summaries.save();
    },
  });
  process.exit(0);
}
