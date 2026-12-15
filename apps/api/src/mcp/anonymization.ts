import {
  createNativePipelineFromConfig,
  createPipelineContext,
  deanonymise,
  loadNativeAnonymizeBinding,
} from "@stll/anonymize";
import { loadNameDictionaries } from "@stll/anonymize-data";

import { loadAnonymizationAllowlistCanonicals } from "@/api/lib/anonymization-allowlist";
import { loadAnonymizationGazetteerEntries } from "@/api/lib/anonymization-blacklist";
import type { AnonymizeTextFieldsInput } from "@/api/mcp/anonymization-core";
import { anonymizeTextFieldsWithDependencies } from "@/api/mcp/anonymization-core";

let dictionariesPromise: ReturnType<typeof loadNameDictionaries> | null = null;
let pipelineQueue: Promise<void> = Promise.resolve();

const getNameDictionaries = async () => {
  dictionariesPromise ??= loadNameDictionaries();
  return await dictionariesPromise;
};

const runWithPipelineContext = async <T>(
  task: () => Promise<T>,
): Promise<T> => {
  const run = Promise.allSettled([pipelineQueue]).then(task);
  pipelineQueue = Promise.allSettled([run]).then(() => undefined);
  return await run;
};

/** Exported so the wiring test can observe the request path's pipeline config. */
export const anonymizeTextFieldsDependencies = {
  getBinding: loadNativeAnonymizeBinding,
  createNativePipelineFromConfig,
  createPipelineContext,
  deanonymise,
  loadAnonymizationGazetteerEntries,
  loadAnonymizationAllowlistCanonicals,
  loadNameDictionaries: getNameDictionaries,
};

export const anonymizeTextFields = async (input: AnonymizeTextFieldsInput) => {
  if (input.context !== undefined) {
    return await anonymizeTextFieldsWithDependencies({
      ...input,
      dependencies: anonymizeTextFieldsDependencies,
    });
  }

  return await runWithPipelineContext(
    async () =>
      await anonymizeTextFieldsWithDependencies({
        ...input,
        context: createPipelineContext(),
        dependencies: anonymizeTextFieldsDependencies,
      }),
  );
};
