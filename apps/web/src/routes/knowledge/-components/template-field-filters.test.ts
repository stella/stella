import { describe, expect, test } from "bun:test";

import { filtersFromFieldConfig, scanMarkers } from "@stll/template-conditions";
import type { DirectiveKind } from "@stll/template-conditions";

import {
  markerConfigRewrites,
  refusesSave,
} from "@/routes/knowledge/-components/template-field-filters";
import { formatMarker } from "@/routes/knowledge/-components/template-markers";
import { studioFieldToManifestField } from "@/routes/knowledge/-components/template-studio-model";
import {
  defaultStudioField,
  type StudioField,
} from "@/routes/knowledge/-components/template-studio-store";

const fieldFilters = (field: StudioField) =>
  filtersFromFieldConfig(studioFieldToManifestField(field));

const studioField = (patch: Partial<StudioField>): StudioField => ({
  ...defaultStudioField(patch.path ?? "field"),
  ...patch,
});

/**
 * One configured field and the marker text it declares itself with. The chain
 * comes from the shared writer, so this table is about the other half: that a
 * session field reaches that writer as the configuration the author entered,
 * and that the text it produces is what the scanner reads back.
 */
const CONFIGURED_FIELDS = [
  [
    studioField({
      path: "note",
      label: "Note",
      hint: "One line",
      required: true,
    }),
    '{{ note | text | label("Note") | hint("One line") | required }}',
  ],
  [studioField({ path: "rent", inputType: "number" }), "{{ rent | number }}"],
  [
    studioField({
      path: "signed_on",
      inputType: "date",
      dateFormat: { locale: "cs", style: "long" },
    }),
    '{{ signed_on | date("cs-long") }}',
  ],
  [
    studioField({ path: "due_on", inputType: "date" }),
    '{{ due_on | date("iso") }}',
  ],
  [
    studioField({
      path: "company_type",
      inputType: "select",
      options: ["company", "person"],
    }),
    '{{ company_type | select("company", "person") }}',
  ],
  [
    studioField({
      path: "role",
      inputType: "select",
      options: ["a"],
      optionsFrom: "company_type",
    }),
    '{{ role | select("a") | options_from("company_type") }}',
  ],
  ...[
    { lower: 0, upper: 10 },
    { lower: 2, upper: 8 },
    { lower: 4, upper: 4 },
  ].flatMap(({ lower: min, upper: max }) => [
    [
      studioField({
        path: "deposit",
        inputType: "number",
        validation: { min, max, required: true },
      }),
      `{{ deposit | number | required | min(${min}) | max(${max}) }}`,
    ] as const,
    [
      studioField({
        path: "reference",
        validation: { pattern: "^[0-9]+$", minLength: min, maxLength: max },
      }),
      `{{ reference | text | pattern("^[0-9]+$") | min_length(${min}) | max_length(${max}) }}`,
    ] as const,
  ]),
  [
    studioField({
      path: "attendees",
      validation: { minItems: 1, maxItems: 5 },
    }),
    "{{ attendees | text | min_items(1) | max_items(5) }}",
  ],
  [
    studioField({
      path: "summary",
      aiPrompt: "Summarize the dispute.",
      aiSeesDocument: true,
    }),
    '{{ summary | text | ai("Summarize the dispute.", sees_document=true) }}',
  ],
  [
    studioField({ path: "party_name", aiAdapt: true }),
    "{{ party_name | text | ai(adapt=true) }}",
  ],
  [
    studioField({
      path: "buyer",
      lookup: {
        registry: "companies-house",
        formats: [{ key: "full", template: "[name], [city]" }],
      },
      valueSource: {
        type: "lookup",
        lookup: {
          registry: "companies-house",
          formats: [{ key: "full", template: "[name], [city]" }],
        },
      },
    }),
    '{{ buyer | text | lookup("companies-house", full="[name], [city]") }}',
  ],
  [
    studioField({
      path: "matter_title",
      source: { kind: "matter", field: "name" },
      valueSource: {
        type: "binding",
        source: { kind: "matter", field: "name" },
      },
    }),
    '{{ matter_title | text | matter("name") }}',
  ],
  [
    studioField({
      path: "tenant_email",
      source: { kind: "party", role: "opposing_party", field: "email" },
      valueSource: {
        type: "binding",
        source: { kind: "party", role: "opposing_party", field: "email" },
      },
    }),
    '{{ tenant_email | text | party("opposing_party", "email") }}',
  ],
  [
    studioField({
      path: "total",
      formula: "rent * 12",
      valueSource: { type: "formula", formula: "rent * 12" },
    }),
    '{{ total | text | formula("rent * 12") }}',
  ],
  [
    studioField({
      path: "is_company",
      inputType: "boolean",
      condition: "company_type == 'company'",
      valueSource: {
        type: "condition",
        condition: "company_type == 'company'",
      },
    }),
    "{{ is_company | checkbox | condition(\"company_type == 'company'\") }}",
  ],
] as const satisfies readonly (readonly [StudioField, string])[];

const asMarker = (field: StudioField): string =>
  formatMarker({
    kind: "placeholder",
    expr: field.path,
    filters: fieldFilters(field),
  });

describe("field configuration as a filter chain", () => {
  test.each(
    CONFIGURED_FIELDS.map(([field, marker]) => [marker, field] as const),
  )("%s declares itself in the document", (marker, field) => {
    expect(asMarker(field)).toBe(marker);
  });

  test.each(
    CONFIGURED_FIELDS.map(([field, marker]) => [marker, field] as const),
  )(
    "%s is read back by the scanner as the chain it was written from",
    (_marker, field) => {
      const scanned = scanMarkers(asMarker(field)).at(0);
      expect(scanned?.meta).toEqual({
        kind: "placeholder",
        expr: field.path,
        filters: fieldFilters(field),
      });
    },
  );

  test("a field with nothing configured still names its input type", () => {
    expect(asMarker(defaultStudioField("plain"))).toBe("{{ plain | text }}");
  });
});

describe("writing the session into the document", () => {
  /** A document of markers, with the ranges the directive scan reports. Each
   *  directive carries the kind the studio's scan would report for it, so a
   *  loop opener opens a scope the way it does in the editor. */
  const documentWith = (markers: readonly string[]) => {
    const directives: { from: number; to: number; kind: DirectiveKind }[] = [];
    let text = "";
    for (const marker of markers) {
      const meta = scanMarkers(marker).at(0)?.meta;
      directives.push({
        from: text.length,
        to: text.length + marker.length,
        kind: meta?.kind ?? "placeholder",
      });
      text += `${marker} `;
    }
    return {
      directives: directives.map(({ from, kind, to }) => ({
        from,
        to,
        kind,
        expr: "",
        block: false,
      })),
      markerText: ({ from, to }: { from: number; to: number }) =>
        text.slice(from, to),
    };
  };

  test("puts a field's configuration into its own marker", () => {
    const doc = documentWith(["{{ rent }}", "{{ other }}"]);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [
        studioField({ path: "rent", inputType: "number", label: "Rent" }),
      ],
    });

    expect(rewrites).toEqual([
      { from: 0, to: 10, text: '{{ rent | number | label("Rent") }}' },
    ]);
    expect(unplaced).toEqual([]);
  });

  test("leaves a marker whose text already reads that way", () => {
    const doc = documentWith(['{{ rent | number | label("Rent") }}']);
    expect(
      markerConfigRewrites({
        ...doc,
        fields: [
          studioField({ path: "rent", inputType: "number", label: "Rent" }),
        ],
      }).rewrites,
    ).toEqual([]);
  });

  test("writes only the repeat's own filters on a loop opener, keeping its prefix", () => {
    const doc = documentWith(["{%tr for person in people %}"]);
    const [rewrite] = markerConfigRewrites({
      ...doc,
      fields: [
        studioField({
          path: "people",
          label: "People",
          validation: { minItems: 2 },
        }),
      ],
    }).rewrites;

    expect(rewrite?.text).toBe(
      '{%tr for person in people | label("People") | min_items(2) %}',
    );
    expect(scanMarkers(rewrite?.text ?? "").at(0)?.prefix).toBe("row");
  });

  test("an item marker is addressed by the path the manifest speaks", () => {
    // The body writes the loop's alias; the session field is `people.name`,
    // the way the server reads it back out of the document.
    const doc = documentWith([
      "{% for person in people %}",
      "{{ person.name }}",
      "{% endfor %}",
    ]);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [studioField({ path: "people.name", label: "Full name" })],
    });

    expect(rewrites.map(({ text }) => text)).toEqual([
      '{{ person.name | text | label("Full name") }}',
    ]);
    expect(unplaced).toEqual([]);
  });

  test("a marker the loop already closed is not an item of it", () => {
    const doc = documentWith([
      "{% for person in people %}",
      "{% endfor %}",
      "{{ person.name }}",
    ]);

    expect(
      markerConfigRewrites({
        ...doc,
        fields: [studioField({ path: "people.name", label: "Full name" })],
      }).rewrites,
    ).toEqual([]);
  });

  test("a boolean an {% if %} reads is not a loss when it has no marker", () => {
    // The derived manifest reads `boolean` off the structure, so the session
    // holds such a field for every conditional block. Reporting them would
    // warn on every save of every template that has one.
    const doc = documentWith(["{{ rent }}"]);
    expect(
      markerConfigRewrites({
        ...doc,
        fields: [studioField({ path: "is_company", inputType: "boolean" })],
      }).unplaced,
    ).toEqual([]);
  });

  test("a configuration with no marker to carry it is reported, not dropped", () => {
    const doc = documentWith(["{{ rent }}"]);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [
        studioField({ path: "rent" }),
        studioField({
          path: "is_company",
          inputType: "boolean",
          valueSource: {
            type: "condition",
            condition: "kind == 'company'",
          },
        }),
      ],
    });

    expect(rewrites.map(({ text }) => text)).toEqual(["{{ rent | text }}"]);
    expect(unplaced).toEqual([{ reason: "no-marker", path: "is_company" }]);
  });

  test("a repeat's label cannot carry a brace, because a tag has no quoted text", () => {
    const doc = documentWith(["{%p for person in people %}"]);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [studioField({ path: "people", label: "People {A}" })],
    });

    expect(rewrites).toEqual([]);
    expect(unplaced).toEqual([
      { reason: "unwritable", path: "people", filter: "label" },
    ]);
  });

  test("a value marker's own argument carries a brace fine", () => {
    const doc = documentWith(["{{ zip }}"]);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [
        studioField({ path: "zip", validation: { pattern: "^[0-9]{5}$" } }),
      ],
    });

    expect(rewrites.map(({ text }) => text)).toEqual([
      '{{ zip | text | pattern("^[0-9]{5}$") }}',
    ]);
    expect(unplaced).toEqual([]);
  });
  test("a rule goes into the {% if %} tag that reads its path", () => {
    const doc = documentWith([
      "{% if is_company %}",
      "{{ rent }}",
      "{% elif is_company %}",
      "{% endif %}",
    ]);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [
        studioField({
          path: "is_company",
          inputType: "boolean",
          valueSource: { type: "condition", condition: 'kind == "company"' },
        }),
      ],
    });

    // Every tag that asks the question, because the rule is what the question
    // now is: there is no value to print, so no marker to hold a chain.
    expect(rewrites.map(({ text }) => text)).toEqual([
      '{% if kind == "company" %}',
      '{% elif kind == "company" %}',
    ]);
    expect(unplaced).toEqual([]);
  });

  test("an asked condition keeps its label on the {% if %} tag that reads it", () => {
    const doc = documentWith([
      "{% if buyer_is_a_consumer %}",
      "{% elif buyer_is_a_consumer %}",
      "{% endif %}",
    ]);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [
        studioField({
          path: "buyer_is_a_consumer",
          inputType: "boolean",
          label: "Buyer is a consumer",
        }),
      ],
    });

    expect(rewrites.map(({ text }) => text)).toEqual([
      '{% if buyer_is_a_consumer | checkbox | label("Buyer is a consumer") %}',
      '{% elif buyer_is_a_consumer | checkbox | label("Buyer is a consumer") %}',
    ]);
    expect(unplaced).toEqual([]);
  });

  test("an AI-decided condition keeps its instructions on the tag", () => {
    const doc = documentWith(["{% if buyer_is_a_consumer %}", "{% endif %}"]);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [
        studioField({
          path: "buyer_is_a_consumer",
          inputType: "boolean",
          aiPrompt: "Is the buyer a consumer?",
          aiSeesDocument: true,
        }),
      ],
    });

    expect(rewrites.map(({ text }) => text)).toEqual([
      '{% if buyer_is_a_consumer | checkbox | ai("Is the buyer a consumer?", sees_document=true) %}',
    ]);
    expect(unplaced).toEqual([]);
  });

  test("a condition the document has nothing to say about stays as it was written", () => {
    const doc = documentWith(["{% if signed %}", "{% endif %}"]);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [studioField({ path: "signed", inputType: "boolean" })],
    });

    expect(rewrites).toEqual([]);
    expect(unplaced).toEqual([]);
  });

  test("clearing an asked condition's label takes the chain off the tag again", () => {
    const doc = documentWith(['{% if signed | checkbox | label("Signed") %}']);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [studioField({ path: "signed", inputType: "boolean" })],
    });

    expect(rewrites.map(({ text }) => text)).toEqual([
      "{% if signed | checkbox %}",
    ]);
    expect(unplaced).toEqual([]);
  });

  test("a condition the document also prints keeps its chain on the marker", () => {
    const doc = documentWith(["{% if signed %}", "{{ signed }}"]);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [
        studioField({ path: "signed", inputType: "boolean", label: "Signed" }),
      ],
    });

    expect(rewrites.map(({ text }) => text)).toEqual([
      '{{ signed | checkbox | label("Signed") }}',
    ]);
    expect(unplaced).toEqual([]);
  });

  test("a field the document also prints keeps its rule in its own marker", () => {
    const doc = documentWith(["{% if is_company %}", "{{ is_company }}"]);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [
        studioField({
          path: "is_company",
          inputType: "boolean",
          valueSource: { type: "condition", condition: 'kind == "company"' },
        }),
      ],
    });

    expect(rewrites.map(({ text }) => text)).toEqual([
      '{{ is_company | checkbox | condition("kind == \\"company\\"") }}',
    ]);
    expect(unplaced).toEqual([]);
  });

  test("a rule over a calculation has no tag to live in, so the save is refused", () => {
    const doc = documentWith(["{% if over_budget %}", "{% endif %}"]);
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [
        studioField({
          path: "over_budget",
          inputType: "boolean",
          valueSource: {
            type: "condition",
            conditionAst: {
              type: "compare",
              op: "gt",
              left: { type: "formula", expr: "rent * 12" },
              right: { type: "literal", value: 1000 },
            },
          },
        }),
      ],
    });

    expect(rewrites).toEqual([]);
    expect(unplaced).toEqual([
      { reason: "unspellable-rule", path: "over_budget" },
    ]);
    expect(unplaced.filter(refusesSave)).toHaveLength(1);
  });

  test("a lookup on a field the document never prints bare rides its renderings", () => {
    const doc = documentWith(["{{ company.name }}", "{{ company.krs }}"]);
    const lookup = {
      registry: "krs" as const,
      formats: [
        { key: "name", template: "[name]" },
        { key: "krs", template: "[krs]" },
      ],
    };
    const { rewrites, unplaced } = markerConfigRewrites({
      ...doc,
      fields: [
        studioField({
          path: "company",
          label: "Buyer",
          lookup,
          valueSource: { type: "lookup", lookup },
        }),
      ],
    });

    expect(rewrites.map(({ text }) => text)).toEqual([
      '{{ company.name | text | label("Buyer") | lookup("krs", name="[name]", krs="[krs]") }}',
      '{{ company.krs | text | label("Buyer") | lookup("krs", name="[name]", krs="[krs]") }}',
    ]);
    expect(unplaced).toEqual([]);
  });
});
