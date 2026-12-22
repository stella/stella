import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { captureTemplateModel } from "@/api/tests/helpers/template-model";

const testState = createTestState({ file: import.meta.path, config: env });

export const captureRewriteModel = (
  paragraphs: { index: number; text: string }[],
) => captureTemplateModel(testState, { paragraphs });
