import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { captureTemplateModel } from "@/api/tests/helpers/template-model";

const testState = createTestState({ file: import.meta.path, config: env });

export const capturePrepareModel = () =>
  captureTemplateModel(testState, {
    suggestions: [
      {
        literalText: "Old Company",
        fieldPath: "firm",
        inputType: null,
        label: null,
        hint: null,
        exampleValue: null,
        aiPrompt: null,
      },
    ],
  });
