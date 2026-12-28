import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { withTemplateModel } from "@/api/tests/helpers/template-model";

export const withSummaryModel = async (
  summary: string,
  run: (
    prompts: readonly string[],
    store: ReturnType<typeof startFakeS3>,
  ) => Promise<void>,
) =>
  await withTemplateModel({ summary }, async (prompts) => {
    const store = startFakeS3();
    try {
      await run(prompts, store);
    } finally {
      store.stop();
    }
  });
