import { withTestConfig } from "@stll/test-state";

import { env } from "@/api/env";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { captureTemplateModel } from "@/api/tests/helpers/template-model";

export const withSummaryModel = async (
  summary: string,
  run: (
    prompts: readonly string[],
    store: ReturnType<typeof startFakeS3>,
  ) => Promise<void>,
) =>
  await withTestConfig(env, async (testState) => {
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
  });
