import { withTemplateModel } from "@/api/tests/helpers/template-model";

export const withPrepareModel = async (
  run: (prompts: readonly string[]) => Promise<void>,
) =>
  await withTemplateModel(
    {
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
    },
    run,
  );
