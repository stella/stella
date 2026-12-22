import type { ScriptedProviderTestState } from "@/api/tests/helpers/chat-scripted-provider";
import { captureTemplateModel } from "@/api/tests/helpers/template-model";

/** Each test file passes its own fixture: one created here would belong to the
 *  first file that imports this module and be closed for the next. */
export const capturePrepareModel = (testState: ScriptedProviderTestState) =>
  captureTemplateModel(testState, {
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
