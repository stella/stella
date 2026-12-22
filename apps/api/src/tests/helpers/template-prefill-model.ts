import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { captureTemplateModel } from "@/api/tests/helpers/template-model";

const testState = createTestState({ file: import.meta.path, config: env });

export const capturePrefillModel = (value: string) =>
  captureTemplateModel(testState, {
    fields: [{ id: "f1", value, sourceSnippet: value }],
  });
