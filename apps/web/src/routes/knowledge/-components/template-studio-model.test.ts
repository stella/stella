import { describe, expect, test } from "bun:test";

import {
  parseFields,
  studioFieldToManifestField,
} from "./template-studio-model";
import {
  defaultStudioField,
  useTemplateStudioStore,
} from "./template-studio-store";
import {
  type TemplateEditableField,
  templateValueSourcePatch,
  templateValueSourceTransition,
} from "./template-value-source";

/** The persisted shape of one parsed field, or null when nothing parsed. */
const persisted = (fields: ReturnType<typeof parseFields>) => {
  const [field] = fields;
  return field === undefined ? null : studioFieldToManifestField(field);
};

describe("template value-source state", () => {
  test.each([
    { length: 8.5, upper: 10 },
    { length: 0, upper: 0 },
  ])(
    "keeps the supported manifest bounds for a maximum length of $length",
    ({ length, upper }) => {
      const validation = {
        required: false,
        minLength: Number.NaN,
        maxLength: length,
        min: -1,
        max: upper,
        minItems: "3",
        maxItems: Number.POSITIVE_INFINITY,
        other: 42,
      };
      const fields = parseFields({
        fields: [{ path: "reference", inputType: "text", validation }],
      });
      expect(persisted(fields)?.validation).toEqual({
        required: false,
        maxLength: Math.floor(length),
        max: upper,
      });
    },
  );

  test("drops rival persisted sources and round-trips the selected source", () => {
    const fields = parseFields({
      version: 1,
      fields: [
        {
          path: "company",
          inputType: "text",
          lookup: {
            registry: "companies-house",
            formats: [{ key: "output_1", template: "{{name}}" }],
          },
          formula: "1 + 1",
        },
      ],
    });

    expect(fields.at(0)?.valueSource).toEqual({
      type: "formula",
      formula: "1 + 1",
    });
    expect(persisted(fields)).toEqual({
      path: "company",
      inputType: "text",
      formula: "1 + 1",
    });
  });

  test("keeps a formula exclusive when a legacy lookup sibling is present", () => {
    const fields = parseFields({
      fields: [
        {
          path: "amount",
          inputType: "number",
          formula: "base * 2",
          lookup: {
            registry: "companies-house",
            formats: [{ key: "output_1", template: "{{name}}" }],
          },
        },
      ],
    });

    expect(fields.at(0)?.valueSource).toEqual({
      type: "formula",
      formula: "base * 2",
    });
    expect(persisted(fields)).toEqual({
      path: "amount",
      inputType: "number",
      formula: "base * 2",
    });
  });

  test("preserves AI adaptation for a registry lookup", () => {
    const fields = parseFields({
      fields: [
        {
          path: "company",
          inputType: "text",
          aiPrompt: "Match the surrounding grammatical case.",
          aiAdapt: true,
          lookup: {
            registry: "companies-house",
            formats: [{ key: "output_1", template: "{{name}}" }],
          },
        },
      ],
    });

    expect(persisted(fields)).toEqual({
      path: "company",
      inputType: "text",
      aiPrompt: "Match the surrounding grammatical case.",
      aiAdapt: true,
      lookup: {
        registry: "companies-house",
        formats: [{ key: "output_1", template: "{{name}}" }],
      },
    });
  });

  test("preserves AI drafting for a plain input field", () => {
    const fields = parseFields({
      fields: [
        {
          path: "company",
          inputType: "text",
          aiPrompt: "Draft the company name.",
          aiSeesDocument: true,
        },
      ],
    });

    expect(persisted(fields)).toEqual({
      path: "company",
      inputType: "text",
      aiPrompt: "Draft the company name.",
      aiSeesDocument: true,
    });
  });

  test("does not serialize a stale legacy sibling against the discriminator", () => {
    const [field] = parseFields({
      fields: [{ path: "amount", inputType: "number" }],
    });
    if (field === undefined) {
      throw new Error("expected parsed field");
    }

    expect(
      studioFieldToManifestField({ ...field, formula: "base * 2" }),
    ).toEqual({ path: "amount", inputType: "number" });
  });

  test("drops AI settings that are incompatible with the selected source", () => {
    const fields = parseFields({
      fields: [
        {
          path: "amount",
          inputType: "number",
          formula: "base * 2",
          aiPrompt: "Legacy prompt",
          aiAdapt: true,
          aiSeesDocument: true,
        },
      ],
    });

    expect(persisted(fields)).toEqual({
      path: "amount",
      inputType: "number",
      formula: "base * 2",
    });
  });

  test("preserves an empty formula while editing, then omits it on save", () => {
    const field = {
      path: "amount",
      kind: "number",
      label: "Amount",
      inputType: "number",
      required: false,
      options: [],
      formula: "",
      valueSource: { type: "input" },
    } satisfies TemplateEditableField;
    const draft = {
      ...field,
      ...templateValueSourcePatch(field, { preserveDraft: true }),
    };

    expect(draft.valueSource).toEqual({ type: "formula", formula: "" });
    expect(
      studioFieldToManifestField({
        ...draft,
        aiPrompt: undefined,
        aiAdapt: false,
        aiSeesDocument: false,
      }),
    ).toEqual({ path: "amount", label: "Amount", inputType: "number" });
  });

  test("constructs an explicit formula transition from a lookup", () => {
    const field = {
      path: "amount",
      kind: "number",
      label: "Amount",
      inputType: "number",
      required: false,
      options: [],
      lookup: {
        registry: "companies-house",
        formats: [{ key: "output_1", template: "{{name}}" }],
      },
      valueSource: {
        type: "lookup",
        lookup: {
          registry: "companies-house",
          formats: [{ key: "output_1", template: "{{name}}" }],
        },
      },
    } satisfies TemplateEditableField;

    expect(
      templateValueSourceTransition({
        field,
        patch: { formula: "" },
        preserveDraft: true,
      }),
    ).toEqual({
      valueSource: { type: "formula", formula: "" },
      lookup: undefined,
      formula: "",
      source: undefined,
      condition: undefined,
      conditionAst: undefined,
    });
  });
});

test("undo and redo follow the mirrored field without overriding an explicit AI choice", () => {
  const studio = useTemplateStudioStore.getState();
  const path = "signer";
  const templateId = "engagement";
  const original = { type: "field", path, from: 1 } as const;
  const mirror = { type: "field", path, from: 30 } as const;
  const adapts = () => useTemplateStudioStore.getState().fields.at(0)?.aiAdapt;
  studio.init({ templateId, fields: [defaultStudioField(path)] });
  try {
    studio.setOutline([original, mirror]);
    studio.adaptMirroredField(path);
    expect(adapts()).toBe(true);
    studio.setOutline([original]);
    expect(adapts()).toBe(false);
    studio.setOutline([original, mirror]);
    expect(adapts()).toBe(true);
    const renamed = { ...original, path: "client" };
    const renamedMirror = { ...mirror, path: renamed.path };
    studio.setOutline([renamed, renamedMirror]);
    studio.renameField(path, renamed.path);
    expect(adapts()).toBe(true);
    studio.setOutline([renamed]);
    expect(adapts()).toBe(false);
    studio.setOutline([renamed, renamedMirror]);
    expect(adapts()).toBe(true);
    studio.upsertField(renamed.path, { aiAdapt: true });
    studio.setOutline([renamed]);
    expect(adapts()).toBe(true);
  } finally {
    studio.reset(templateId);
    studio.setOutline([]);
  }
});
