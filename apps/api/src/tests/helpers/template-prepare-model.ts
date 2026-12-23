import { withTestConfig } from "@stll/test-state";

import { env } from "@/api/env";
import { captureTemplateModel } from "@/api/tests/helpers/template-model";

export const withPrepareModel = async (
  run: (prompts: readonly string[]) => Promise<void>,
) =>
  await withTestConfig(env, async (testState) => {
    const model = captureTemplateModel(testState, {
      suggestions: [
        {
          literalText: "Cedar Dock Partners",
          fieldPath: "firm",
          inputType: null,
          label: null,
          hint: null,
          exampleValue: null,
          aiPrompt: null,
        },
      ],
    });
    try {
      await run(model.prompts);
    } finally {
      model.restore();
    }
  });
