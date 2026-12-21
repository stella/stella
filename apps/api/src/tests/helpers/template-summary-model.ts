import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { captureTemplateModel } from "@/api/tests/helpers/template-model";

const testState = createTestState({ file: import.meta.path, config: env });

export const withSummaryModel = async (
  summary: string,
  run: (
    prompts: readonly string[],
    store: ReturnType<typeof startFakeS3>,
  ) => Promise<void>,
) => {
  const model = captureTemplateModel(testState, { summary });
  try {
    const store = startFakeS3();
    try {
      await run(model.prompts, store);
    } finally {
      store.stop();
    }
  } finally {
    model.restore();
  }
};
