import { describe, expect, expectTypeOf, test } from "bun:test";
import * as v from "valibot";

import {
  mcpAliasConflictMessage,
  mcpItemAliasConflict,
  resolveDeprecatedInputAliases,
} from "@stll/api-contract/mcp-deprecated-aliases";
import type {
  FieldSource,
  fieldSourceToolInputSchema,
} from "@stll/docx-engine/binding-sources";
import { fieldMetaToolInputSchema } from "@stll/docx-engine/types";

import type { TemplateFieldSourceInput } from "@/api/mcp/template-field-input";
import {
  DEFAULT_LOOKUP_FORMAT,
  templateFieldInputSchema,
  toFieldMetaToolInput,
  toTemplateFieldWireInput,
} from "@/api/mcp/template-field-input";
import {
  configureTemplateFieldsArgsSchema,
  parseConfigureEntries,
} from "@/api/mcp/template-tools";
import { toTemplateDetailPayload } from "@/api/mcp/template-tools-text-fields";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const TEMPLATE_ID = "6f1f4d1e-59b0-4b4f-9a35-4b0ba0f7a1c9";

/** The `fields` entries read the way configure_template_fields reads them:
 * through the tool input schema, which is where null-as-absence lives. */
const parseFieldsOverlay = (fields: unknown) =>
  v.safeParse(configureTemplateFieldsArgsSchema, {
    template_id: TEMPLATE_ID,
    fields,
  });

const sortedKeys = (entries: object): string[] =>
  Object.keys(entries).toSorted();

const camelize = (key: string): string =>
  key.replace(/_(.)/gu, (_match: string, letter: string) =>
    letter.toUpperCase(),
  );

const sortedCamelKeys = (entries: object): string[] =>
  Object.keys(entries).map(camelize).toSorted();

const snakeize = (key: string): string =>
  key.replace(/[A-Z]/gu, (letter: string) => `_${letter.toLowerCase()}`);

const advertised = templateFieldInputSchema.pipe[0].entries;
const persisted = fieldMetaToolInputSchema.pipe[0].entries;

type PersistedField = v.InferOutput<typeof fieldMetaToolInputSchema>;

/**
 * The persisted keys the wire's single `source` union folds up. Each is
 * reachable through exactly one branch of that union, so none of them is
 * advertised under its own snake_case key any more.
 */
const PERSISTED_KEYS_FOLDED_INTO_SOURCE = [
  "aiAdapt",
  "aiPrompt",
  "aiSeesDocument",
  "condition",
  "formula",
  "lookup",
] as const satisfies readonly (keyof typeof persisted)[];

const isFoldedIntoSource = (key: string): boolean =>
  PERSISTED_KEYS_FOLDED_INTO_SOURCE.some((folded) => folded === key);

/**
 * What a described field reports about the document rather than about the
 * field's own configuration. An entry takes these back so a described field
 * is an entry as it stands, and stores none of them.
 */
const DESCRIBED_ONLY_KEYS = ["visible_when"] as const;

/** Whether a key, in either spelling, is one a described field reports. */
const isDescribedOnly = (key: string): boolean =>
  DESCRIBED_ONLY_KEYS.some(
    (described) => described === key || camelize(described) === key,
  );

describe("template field input schema", () => {
  test("preserves the persisted source union in the portable schema", () => {
    expectTypeOf<
      v.InferOutput<typeof fieldSourceToolInputSchema>
    >().toEqualTypeOf<FieldSource>();
  });

  test("advertises the persisted tool-input keys in snake_case, bar the ones source folds up", () => {
    expect(
      sortedCamelKeys(advertised).filter((key) => !isDescribedOnly(key)),
    ).toEqual(sortedKeys(persisted).filter((key) => !isFoldedIntoSource(key)));
    expect(sortedKeys(advertised)).toEqual(
      expect.arrayContaining([...DESCRIBED_ONLY_KEYS]),
    );
  });

  test("a described template's fields go back as configure entries, unchanged", () => {
    // What create_template, list_templates and configure_template_fields
    // answer with: one field under a branch condition, one under none.
    const described = toTemplateDetailPayload(
      asTestRaw<Parameters<typeof toTemplateDetailPayload>[0]>(TEMPLATE_ID),
      asTestRaw<Parameters<typeof toTemplateDetailPayload>[1]>({
        fields: [
          {
            path: "company",
            label: "Company",
            inputType: "text",
            required: true,
            visibleWhen: "type == 'corp'",
          },
          {
            path: "signed_on",
            label: null,
            inputType: "date",
            required: false,
            dateFormat: { locale: "cs", style: "long" },
            visibleWhen: null,
          },
        ],
        arrays: [],
        conditions: [],
      }),
    );
    expect(described.fields.map((field) => field.visible_when)).toEqual([
      "type == 'corp'",
      null,
    ]);

    // The fields exactly as the payload carries them, read under the names
    // the tool takes, through the schema it parses its arguments with.
    const sent = resolveDeprecatedInputAliases("configure_template_fields", {
      template_id: TEMPLATE_ID,
      fields: structuredClone(described.fields),
    });
    if (!sent.ok) {
      throw new Error(JSON.stringify(sent.issues));
    }
    const copiedBack = v.safeParse(
      configureTemplateFieldsArgsSchema,
      sent.value,
    );
    expect(copiedBack.issues).toBeUndefined();
    expect(copiedBack.success).toBe(true);
    expect(
      (copiedBack.success ? copiedBack.output.fields : []).map(
        (field) => field.visible_when,
      ),
    ).toEqual(["type == 'corp'", null]);

    // What the document decides is read off the entry and not stored.
    const stored = (copiedBack.success ? copiedBack.output.fields : []).map(
      toFieldMetaToolInput,
    );
    expect(stored).toEqual([
      { path: "company", label: "Company", inputType: "text", required: true },
      {
        path: "signed_on",
        inputType: "date",
        required: false,
        dateFormat: { locale: "cs", style: "long" },
      },
    ]);

    // The call the payload spells out goes back as it stands too.
    expect(
      v.safeParse(
        configureTemplateFieldsArgsSchema,
        structuredClone(described.configure),
      ).success,
    ).toBe(true);
  });

  test("a described field served under both condition keys goes back as one entry", () => {
    // A listed client of the previous release reads the condition under
    // `visibleWhen`, so the answer carries it under both keys.
    const served = [
      { path: "company", visible_when: "type == 'corp'" },
      { path: "signed_on", visible_when: null },
    ].map((field) => ({ ...field, visibleWhen: field.visible_when }));

    const sent = resolveDeprecatedInputAliases("configure_template_fields", {
      template_id: TEMPLATE_ID,
      fields: served,
    });
    if (!sent.ok) {
      throw new Error(JSON.stringify(sent.issues));
    }
    const parsed = v.safeParse(configureTemplateFieldsArgsSchema, sent.value);

    expect(parsed.issues).toBeUndefined();
    expect(parsed.output).toEqual({
      template_id: TEMPLATE_ID,
      fields: [
        { path: "company", visible_when: "type == 'corp'" },
        { path: "signed_on", visible_when: null },
      ],
    });
  });

  test("an entry whose two condition keys disagree is refused on its own", () => {
    const entry = {
      path: "company",
      visible_when: "type == 'corp'",
      visibleWhen: "type == 'llc'",
    };
    const sent = resolveDeprecatedInputAliases("configure_template_fields", {
      template_id: TEMPLATE_ID,
      fields: [{ path: "other" }, entry],
    });
    if (!sent.ok) {
      throw new Error(JSON.stringify(sent.issues));
    }

    expect(mcpItemAliasConflict("configure_template_fields", entry)).toEqual(
      expect.objectContaining({ old: "visibleWhen", new: "visible_when" }),
    );
    expect(
      v.safeParse(configureTemplateFieldsArgsSchema, sent.value).success,
    ).toBe(false);
  });

  test("the tool refuses that entry whole and applies its siblings", () => {
    const sent = resolveDeprecatedInputAliases("configure_template_fields", {
      template_id: TEMPLATE_ID,
      fields: [
        { path: "other" },
        {
          path: "company",
          label: "Company",
          visible_when: "type == 'corp'",
          visibleWhen: "type == 'llc'",
        },
        // Both names with one value are one condition stated twice.
        { path: "agreed", visible_when: "x", visibleWhen: "x" },
      ],
    });
    if (!sent.ok) {
      throw new Error(JSON.stringify(sent.issues));
    }

    const parsed = parseConfigureEntries(sent.value);
    if (parsed.type !== "parsed") {
      throw new Error("the request was refused as a whole");
    }
    expect(parsed.applied).toEqual([0, 2]);
    expect(parsed.fields.map((field) => field.path)).toEqual([
      "other",
      "agreed",
    ]);
    expect(parsed.issues).toEqual([
      expect.objectContaining({
        index: 1,
        message: mcpAliasConflictMessage({
          old: "visibleWhen",
          new: "visible_when",
        }),
      }),
    ]);
  });

  test("a condition stated as none disagrees with one under the earlier key", () => {
    // `null` states that the field is under no condition, so it is not a
    // placeholder the earlier key may fill in.
    for (const entry of [
      { path: "company", visible_when: null, visibleWhen: "type == 'llc'" },
      { path: "company", visible_when: "type == 'llc'", visibleWhen: null },
    ]) {
      const sent = resolveDeprecatedInputAliases("configure_template_fields", {
        template_id: TEMPLATE_ID,
        fields: [entry],
      });
      if (!sent.ok) {
        throw new Error(JSON.stringify(sent.issues));
      }

      expect(mcpItemAliasConflict("configure_template_fields", entry)).toEqual(
        expect.objectContaining({ old: "visibleWhen", new: "visible_when" }),
      );
      expect(
        v.safeParse(configureTemplateFieldsArgsSchema, sent.value).success,
      ).toBe(false);
    }
  });

  test("refuses the flat derived keys the source union replaced", () => {
    for (const key of PERSISTED_KEYS_FOLDED_INTO_SOURCE) {
      const parsed = parseFieldsOverlay([
        { path: "company", [snakeize(key)]: "anything" },
      ]);
      expect(parsed.success).toBe(false);
    }
  });

  test("advertises the persisted validation keys in snake_case", () => {
    expect(
      sortedCamelKeys(advertised.validation.wrapped.pipe[0].entries),
    ).toEqual(sortedKeys(persisted.validation.wrapped.pipe[0].entries));
  });

  test("maps every advertised key onto its persisted spelling", () => {
    const mapped = toFieldMetaToolInput({
      path: "company",
      label: "Company",
      hint: "Enter the registry number",
      input_type: "select",
      options: ["director", "proxy"],
      validation: {
        required: true,
        min_length: 1,
        max_length: 64,
        min: 0,
        max: 12,
        pattern: "^.+$",
        min_items: 1,
        max_items: 3,
      },
      required: true,
      options_from: "parties",
      source: { type: "contact", field: "displayName" },
      date_format: { locale: "cs", style: "long" },
    });

    // Every persisted key the surface can write is named: the plain ones with
    // their value, and the derived-source ones the chosen branch does not use
    // cleared, so merging this entry onto a field configured differently
    // leaves no half of the old branch behind.
    expect(sortedKeys(mapped)).toEqual(sortedKeys(persisted));
    for (const key of sortedKeys(persisted).filter(isFoldedIntoSource)) {
      const set = key === "source";
      expect(
        asTestRaw<Record<string, unknown>>(mapped)[key] === undefined,
      ).toBe(!set);
    }
    expect(sortedKeys(mapped.validation ?? {})).toEqual(
      sortedKeys(persisted.validation.wrapped.pipe[0].entries),
    );
  });

  /**
   * Every key the union folds up still has to reach the manifest under its
   * persisted spelling. One entry per branch, so a branch that stops writing
   * its persisted half fails here rather than silently dropping the field's
   * source. Keyed by branch so a failure names the branch.
   */
  describe("folds each source branch onto its persisted spelling", () => {
    const BRANCH_CASES = {
      person: { source: { type: "person" }, persisted: {} },
      ai_drafted: {
        source: {
          type: "ai",
          prompt: "Draft the recitals",
          sees_document: true,
        },
        persisted: {
          aiPrompt: "Draft the recitals",
          aiSeesDocument: true,
        },
      },
      ai_adapted: {
        source: { type: "ai", adapt: true },
        persisted: { aiAdapt: true },
      },
      lookup: {
        source: {
          type: "lookup",
          registry: "krs",
          formats: [{ key: "default", template: "[name]" }],
        },
        persisted: {
          lookup: {
            registry: "krs",
            formats: [{ key: "default", template: "[name]" }],
          },
        },
      },
      lookup_without_formats: {
        source: { type: "lookup", registry: "ares" },
        persisted: {
          lookup: { registry: "ares", formats: [{ ...DEFAULT_LOOKUP_FORMAT }] },
        },
      },
      contact: {
        source: { type: "contact", field: "displayName" },
        persisted: { source: { kind: "contact", field: "displayName" } },
      },
      party: {
        source: {
          type: "party",
          role: "opposing_party",
          field: "organizationName",
        },
        persisted: {
          source: {
            kind: "party",
            role: "opposing_party",
            field: "organizationName",
          },
        },
      },
      matter: {
        source: { type: "matter", field: "reference" },
        persisted: { source: { kind: "matter", field: "reference" } },
      },
      attorney: {
        source: { type: "attorney", ref: "lead", field: "name" },
        persisted: { source: { kind: "attorney", ref: "lead", field: "name" } },
      },
      firm: {
        source: { type: "firm", field: "name" },
        persisted: { source: { kind: "firm", field: "name" } },
      },
      formula: {
        source: { type: "formula", expression: "rent * 12" },
        persisted: { formula: "rent * 12" },
      },
      condition: {
        source: { type: "condition", expression: "type == 'corp'" },
        persisted: { condition: "type == 'corp'" },
      },
    } satisfies Record<
      string,
      { persisted: Partial<PersistedField>; source: TemplateFieldSourceInput }
    >;

    for (const [name, { persisted: expected, source }] of Object.entries(
      BRANCH_CASES,
    )) {
      test(name, () => {
        expect(
          toFieldMetaToolInput(
            v.parse(templateFieldInputSchema, { path: "company", source }),
          ),
        ).toEqual({ path: "company", ...expected });
      });
    }
  });

  test("an ai source names exactly one of prompt and adapt", () => {
    // The two halves are separate derived sources in the manifest, so the one
    // combination the union can still spell is refused here.
    const both = v.safeParse(templateFieldInputSchema, {
      path: "recitals",
      source: { type: "ai", prompt: "Draft it", adapt: true },
    });
    expect(both.success).toBe(false);
    expect(
      both.issues?.some((issue) => issue.path?.at(-1)?.key === "source"),
    ).toBe(true);

    const neither = v.safeParse(templateFieldInputSchema, {
      path: "recitals",
      source: { type: "ai", sees_document: true },
    });
    expect(neither.success).toBe(false);
  });

  test("a second source type cannot be sent alongside the first", () => {
    // What used to be six mutually exclusive optionals is one property: a
    // second source is not a conflicting key, it is an unknown one.
    const parsed = v.safeParse(templateFieldInputSchema, {
      path: "company",
      source: {
        type: "lookup",
        registry: "krs",
        prompt: "Draft the company details",
      },
    });

    expect(parsed.success).toBe(false);
  });

  test("the retired composite keys are not properties of an entry", () => {
    // The document text around the markers is the format now, so a field is
    // never assembled from parts through this surface.
    for (const composite of [
      { parts: [{ key: "street", input_type: "text" }] },
      { format: "{{street}}" },
    ]) {
      expect(
        v.safeParse(templateFieldInputSchema, {
          path: "property_address",
          ...composite,
        }).success,
      ).toBe(false);
    }
  });

  test("omits absent optional keys instead of writing undefined", () => {
    expect(toFieldMetaToolInput({ path: "company" })).toEqual({
      path: "company",
    });
  });

  test("round-trips a parsed field into the persisted tool input", () => {
    const parsed = v.parse(templateFieldInputSchema, {
      path: "company",
      label: "Company",
      input_type: "select",
      options_from: "parties",
      validation: { required: true, min_length: 2, max_items: 4 },
      date_format: { locale: "cs", style: "long" },
    });

    const mapped = toFieldMetaToolInput(parsed);

    expect(v.parse(fieldMetaToolInputSchema, mapped)).toEqual({
      path: "company",
      label: "Company",
      inputType: "select",
      optionsFrom: "parties",
      validation: { required: true, minLength: 2, maxItems: 4 },
      dateFormat: { locale: "cs", style: "long" },
    });
  });

  test("serializes every persisted field key back onto the accepted wire contract", () => {
    const persistedField = v.parse(fieldMetaToolInputSchema, {
      path: "company",
      label: "Company",
      hint: "Enter the registry number",
      inputType: "select",
      options: ["director"],
      validation: {
        required: true,
        minLength: 1,
        maxLength: 64,
        min: 0,
        max: 12,
        pattern: "^.+$",
        minItems: 1,
        maxItems: 3,
      },
      required: true,
      optionsFrom: "parties",
      dateFormat: { locale: "cs", style: "long" },
    });

    const wireField = toTemplateFieldWireInput(persistedField);
    const censusField = toTemplateFieldWireInput({
      ...persistedField,
      aiPrompt: "Draft the scope",
      aiAdapt: true,
      lookup: {
        registry: "krs",
        formats: [{ key: "default", template: "[name]" }],
      },
      source: {
        kind: "contact",
        field: "displayName",
      },
      formula: "rent * 12",
      condition: "type == 'corp'",
    });

    expect(sortedKeys(censusField)).toEqual(
      sortedKeys(advertised).filter((key) => !isDescribedOnly(key)),
    );
    // Every derived half arrives folded into the one `source` property, never
    // beside it: a manifest that broke the single-source invariant still
    // serializes as exactly one branch.
    expect(censusField.source).toEqual({
      type: "lookup",
      registry: "krs",
      formats: [{ key: "default", template: "[name]" }],
    });
    expect(sortedKeys(wireField.validation ?? {})).toEqual(
      sortedKeys(advertised.validation.wrapped.pipe[0].entries),
    );
    expect(
      toFieldMetaToolInput(v.parse(templateFieldInputSchema, wireField)),
    ).toEqual(persistedField);
  });

  test("accepts the describe producer's default flags beside a derived lookup", () => {
    const wireField = toTemplateFieldWireInput({
      path: "company",
      label: null,
      hint: null,
      inputType: "text",
      options: null,
      validation: null,
      required: false,
      lookup: {
        registry: "krs",
        formats: [{ key: "default", template: "[name]" }],
      },
      source: null,
      aiSeesDocument: false,
      aiPrompt: null,
      aiAdapt: false,
      optionsFrom: null,
      dateFormat: null,
    });

    const parsed = parseFieldsOverlay([wireField]);

    expect(parsed.success).toBe(true);
    expect(parsed.output).toEqual({
      template_id: TEMPLATE_ID,
      fields: [
        {
          path: "company",
          input_type: "text",
          required: false,
          source: {
            type: "lookup",
            registry: "krs",
            formats: [{ key: "default", template: "[name]" }],
          },
        },
      ],
    });
  });

  test("rejects the persisted camelCase spellings", () => {
    const result = v.safeParse(templateFieldInputSchema, {
      path: "company",
      inputType: "text",
    });

    expect(result.success).toBe(false);
    expect(
      result.issues?.some((issue) => issue.path?.at(0)?.key === "inputType"),
    ).toBe(true);
  });

  test("keeps a described condition's null as a field under no condition", () => {
    const parsed = parseFieldsOverlay([
      { path: "company", visible_when: null },
    ]);

    expect(parsed.success).toBe(true);
    expect(parsed.output).toMatchObject({
      fields: [{ path: "company", visible_when: null }],
    });
  });

  test("does not erase null typos borrowed from a different schema level", () => {
    const parsed = parseFieldsOverlay([
      { path: "company", validation: { ai_prompt: null } },
    ]);

    expect(parsed.success).toBe(false);
    expect(
      parsed.issues?.some((issue) => issue.path?.at(-1)?.key === "ai_prompt"),
    ).toBe(true);
  });

  /**
   * The overlay is the level a strict tool-schema client fills in most, so
   * every optional property it declares, at every nesting level, must read a
   * `null` as the omission it means. Driving the table off the schemas
   * themselves keeps it total as properties are added.
   */
  describe("reads null as absence for every declared optional property", () => {
    for (const key of Object.keys(advertised)) {
      // A described condition's null is a value: a field under no condition.
      if (key === "path" || isDescribedOnly(key)) {
        continue;
      }
      test(`fields[].${key}`, () => {
        const withNull = parseFieldsOverlay([{ path: "company", [key]: null }]);
        const omitted = parseFieldsOverlay([{ path: "company" }]);
        expect(withNull.success).toBe(omitted.success);
        expect(withNull.output).toEqual(omitted.output);
      });
    }

    for (const key of Object.keys(
      advertised.validation.wrapped.pipe[0].entries,
    )) {
      test(`fields[].validation.${key}`, () => {
        const withNull = parseFieldsOverlay([
          { path: "company", validation: { [key]: null } },
        ]);
        expect(withNull.success).toBe(true);
        expect(withNull.output).toEqual({
          template_id: TEMPLATE_ID,
          fields: [{ path: "company", validation: {} }],
        });
      });
    }

    test("rejects a null under a key the overlay does not declare", () => {
      const parsed = parseFieldsOverlay([
        { path: "company", optionsFrom: null },
      ]);

      expect(parsed.success).toBe(false);
      expect(
        parsed.issues?.some(
          (issue) => issue.path?.at(-1)?.key === "optionsFrom",
        ),
      ).toBe(true);
    });
  });
});
