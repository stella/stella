import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as slimdom from "slimdom";

import {
  collectValidNumIds,
  createDirectiveProcessingContext,
  evaluateCondition,
  flattenTemplateData,
  parseBlockTree,
  processBlockDirectives,
  pruneDanglingNumPr,
  readConditionRawValues,
  resolvePath,
  scanBlockDirectives,
} from "@stll/docx-engine/block-directives";
import { processInlineConditions } from "@stll/docx-engine/inline-conditions";
import { paragraphText, W_NS } from "@stll/docx-engine/ooxml";
import { patchParagraphPlaceholders } from "@stll/docx-engine/rich-patch";
import type { FieldMeta, TemplateData } from "@stll/docx-engine/types";
import { assertProperty } from "@stll/property-testing";
import { numPattern, refPattern } from "@stll/template-conditions";

import { applyManifestFillSteps } from "./manifest-fill-steps";

// ── Helpers ──────────────────────────────────────────────

const WRAP = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>${body}</w:body></w:document>`;

const P = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

const parseBody = (xml: string): slimdom.Element => {
  const doc = slimdom.parseXmlDocument(xml);
  const body = doc.getElementsByTagNameNS(W_NS, "body")[0];
  if (!body) {
    throw new Error("No w:body element found");
  }
  return body;
};

/** Collect all paragraph texts from a body element. */
const bodyTexts = (body: slimdom.Element): string[] => {
  const ps = body.getElementsByTagNameNS(W_NS, "p");
  return [...ps].map((p) => paragraphText(p));
};

// ── evaluateCondition ────────────────────────────────────

describe("evaluateCondition", () => {
  test("truthiness: string present", () => {
    expect(evaluateCondition("name", { name: "Alice" })).toBe(true);
  });

  test("truthiness: empty string", () => {
    expect(evaluateCondition("name", { name: "" })).toBe(false);
  });

  test("truthiness: missing key", () => {
    expect(evaluateCondition("name", {})).toBe(false);
  });

  test("truthiness: boolean true", () => {
    expect(
      evaluateCondition("has_guarantor", {
        has_guarantor: true,
      }),
    ).toBe(true);
  });

  test("truthiness: boolean false", () => {
    expect(
      evaluateCondition("has_guarantor", {
        has_guarantor: false,
      }),
    ).toBe(false);
  });

  test("truthiness: number zero", () => {
    expect(evaluateCondition("count", { count: 0 })).toBe(false);
  });

  test("truthiness: number non-zero", () => {
    expect(evaluateCondition("count", { count: 5 })).toBe(true);
  });

  test("truthiness: non-empty array", () => {
    expect(evaluateCondition("items", { items: [1, 2] })).toBe(true);
  });

  test("truthiness: empty array", () => {
    expect(evaluateCondition("items", { items: [] })).toBe(false);
  });

  test("negation: not truthy", () => {
    expect(
      evaluateCondition("not is_individual", {
        is_individual: true,
      }),
    ).toBe(false);
  });

  test("negation: not falsy", () => {
    expect(
      evaluateCondition("not is_individual", {
        is_individual: false,
      }),
    ).toBe(true);
  });

  test("negation: not missing", () => {
    expect(evaluateCondition("not missing", {})).toBe(true);
  });

  test("equality: string ==", () => {
    expect(
      evaluateCondition('jurisdiction == "CZ"', {
        jurisdiction: "CZ",
      }),
    ).toBe(true);
  });

  test("equality: string == mismatch", () => {
    expect(
      evaluateCondition('jurisdiction == "CZ"', {
        jurisdiction: "SK",
      }),
    ).toBe(false);
  });

  test("inequality: !=", () => {
    expect(
      evaluateCondition('jurisdiction != "CZ"', {
        jurisdiction: "SK",
      }),
    ).toBe(true);
  });

  test("numeric: >", () => {
    expect(evaluateCondition("price > 10000", { price: 15_000 })).toBe(true);
  });

  test("numeric: > false", () => {
    expect(evaluateCondition("price > 10000", { price: 5000 })).toBe(false);
  });

  test("numeric: >=", () => {
    expect(evaluateCondition("price >= 10000", { price: 10_000 })).toBe(true);
  });

  test("numeric: <", () => {
    expect(evaluateCondition("shares < 50", { shares: 30 })).toBe(true);
  });

  test("numeric: <=", () => {
    expect(evaluateCondition("shares <= 50", { shares: 50 })).toBe(true);
  });

  test("numeric underscores: 10_000", () => {
    expect(
      evaluateCondition("price >= 10_000", {
        price: 10_000,
      }),
    ).toBe(true);
  });

  test("logical: and (both true)", () => {
    expect(
      evaluateCondition("has_guarantor and is_company", {
        has_guarantor: true,
        is_company: true,
      }),
    ).toBe(true);
  });

  test("logical: and (one false)", () => {
    expect(
      evaluateCondition("has_guarantor and is_company", {
        has_guarantor: true,
        is_company: false,
      }),
    ).toBe(false);
  });

  test("logical: or (one true)", () => {
    expect(evaluateCondition("a or b", { a: false, b: true })).toBe(true);
  });

  test("logical: or (both false)", () => {
    expect(evaluateCondition("a or b", { a: false, b: false })).toBe(false);
  });

  test("precedence: and binds tighter than or", () => {
    // "a or b and c" → a or (b and c)
    // false or (true and true) → true
    expect(
      evaluateCondition("a or b and c", {
        a: false,
        b: true,
        c: true,
      }),
    ).toBe(true);

    // false or (true and false) → false
    expect(
      evaluateCondition("a or b and c", {
        a: false,
        b: true,
        c: false,
      }),
    ).toBe(false);
  });

  test("dotted path in condition", () => {
    expect(
      evaluateCondition('company.type == "LLC"', {
        company: { type: "LLC" },
      }),
    ).toBe(true);
  });

  test("negation with comparison", () => {
    expect(
      evaluateCondition('not jurisdiction == "CZ"', {
        jurisdiction: "CZ",
      }),
    ).toBe(false);
  });

  test("combined: negation and or", () => {
    expect(
      evaluateCondition("not has_guarantor or price <= 5000", {
        has_guarantor: false,
        price: 10_000,
      }),
    ).toBe(true);
  });

  test("empty expression", () => {
    expect(evaluateCondition("", {})).toBe(false);
  });
});

// ── resolvePath ──────────────────────────────────────────

describe("resolvePath", () => {
  test("simple key", () => {
    expect(resolvePath("name", { name: "Alice" })).toBe("Alice");
  });

  test("nested key", () => {
    expect(
      resolvePath("company.name", {
        company: { name: "Acme" },
      }),
    ).toBe("Acme");
  });

  test("deeply nested", () => {
    expect(resolvePath("a.b.c", { a: { b: { c: 42 } } })).toBe(42);
  });

  test("missing key returns undefined", () => {
    expect(resolvePath("missing", {})).toBeUndefined();
  });

  test("missing nested key returns undefined", () => {
    expect(resolvePath("a.b.c", { a: { b: {} } })).toBeUndefined();
  });

  test("null in path returns undefined", () => {
    expect(resolvePath("a.b", { a: null })).toBeUndefined();
  });
});

// ── flattenTemplateData ──────────────────────────────────

describe("flattenTemplateData", () => {
  test("flat template data preserves own string entries", async () => {
    await assertProperty(
      "flat template data preserves own string entries",
      fc.property(
        fc.array(fc.tuple(fc.string(), fc.string()), { maxLength: 50 }),
        (entries) => {
          const data = Object.fromEntries([
            ["__proto__", "prototype field"],
            ["constructor", "constructor field"],
            ["toString", "string field"],
            ...entries,
          ]);
          const flattened = flattenTemplateData(data);
          expect(Object.entries(flattened)).toEqual(Object.entries(data));
          expect(Object.getPrototypeOf(flattened)).toBe(Object.prototype);
        },
      ),
    );
  });

  test("flat string values", () => {
    expect(flattenTemplateData({ name: "Alice", city: "Prague" })).toEqual({
      name: "Alice",
      city: "Prague",
    });
  });

  test("nested objects", () => {
    expect(
      flattenTemplateData({
        company: { name: "Acme", id: "123" },
      }),
    ).toEqual({
      "company.name": "Acme",
      "company.id": "123",
    });
  });

  test("numbers become strings", () => {
    expect(flattenTemplateData({ price: 1000 })).toEqual({
      price: "1000",
    });
  });

  test("booleans become strings", () => {
    expect(flattenTemplateData({ active: true })).toEqual({ active: "true" });
  });

  test("arrays are skipped", () => {
    expect(
      flattenTemplateData({
        name: "Alice",
        items: [{ x: 1 }],
      }),
    ).toEqual({ name: "Alice" });
  });

  test("deeply nested objects", () => {
    expect(
      flattenTemplateData({
        a: { b: { c: "deep" } },
      }),
    ).toEqual({ "a.b.c": "deep" });
  });
});

// ── scanBlockDirectives ──────────────────────────────────

describe("scanBlockDirectives", () => {
  test("finds {% if %} and {% endif %}", () => {
    const xml = WRAP(
      [
        P("Intro"),
        P("{% if has_guarantor %}"),
        P("Guarantor clause"),
        P("{% endif %}"),
        P("Outro"),
      ].join(""),
    );
    const body = parseBody(xml);
    const directives = scanBlockDirectives(body);

    expect(directives).toEqual([
      {
        kind: "if",
        expression: "has_guarantor",
        filters: [],
        paragraphIndex: 1,
      },
      { kind: "endif", expression: "", paragraphIndex: 3 },
    ]);
  });

  test("a condition tag's chain is the boolean's configuration, not its expression", () => {
    const xml = WRAP(
      [
        P('{% if has_guarantor | checkbox | label("Has a guarantor") %}'),
        P("Guarantor clause"),
        P("{% endif %}"),
      ].join(""),
    );
    const directives = scanBlockDirectives(parseBody(xml));

    expect(directives).toEqual([
      {
        kind: "if",
        // The evaluator reads the bare path: the chain never reaches it.
        expression: "has_guarantor",
        filters: [
          { name: "checkbox", args: [] },
          {
            name: "label",
            args: [{ kind: "positional", value: "Has a guarantor" }],
          },
        ],
        paragraphIndex: 0,
      },
      { kind: "endif", expression: "", paragraphIndex: 2 },
    ]);
  });

  test("finds {% for %} and {% endfor %}", () => {
    const xml = WRAP(
      [
        P("{% for seller in sellers %}"),
        P("{{ seller.name }}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    const directives = scanBlockDirectives(body);

    expect(directives).toEqual([
      {
        alias: "seller",
        filters: [],
        kind: "for",
        expression: "sellers",
        paragraphIndex: 0,
      },
      {
        kind: "endfor",
        expression: "",
        paragraphIndex: 2,
      },
    ]);
  });

  test("finds {% elif %} and {% else %}", () => {
    const xml = WRAP(
      [
        P('{% if jurisdiction == "CZ" %}'),
        P("Czech clause"),
        P('{% elif jurisdiction == "SK" %}'),
        P("Slovak clause"),
        P("{% else %}"),
        P("ICC clause"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    const directives = scanBlockDirectives(body);

    expect(directives).toHaveLength(4);
    expect(directives[0]?.kind).toBe("if");
    expect(directives[1]?.kind).toBe("elif");
    expect(directives[2]?.kind).toBe("else");
    expect(directives[3]?.kind).toBe("endif");
  });

  test("ignores non-directive paragraphs", () => {
    const xml = WRAP([P("Hello {{name}}"), P("Price: {{price}}")].join(""));
    const body = parseBody(xml);
    const directives = scanBlockDirectives(body);

    expect(directives).toEqual([]);
  });

  test("handles extra whitespace", () => {
    const xml = WRAP(
      [
        P("  {% if has_guarantor %}  "),
        P("Content"),
        P("  {% endif %}  "),
      ].join(""),
    );
    const body = parseBody(xml);
    const directives = scanBlockDirectives(body);

    expect(directives).toHaveLength(2);
    expect(directives[0]?.expression).toBe("has_guarantor");
  });
});

// ── parseBlockTree ───────────────────────────────────────

describe("parseBlockTree", () => {
  test("simple if block", () => {
    const directives = [
      { kind: "if" as const, expression: "x", paragraphIndex: 1 },
      { kind: "endif" as const, expression: "", paragraphIndex: 3 },
    ];
    const { blocks, errors } = parseBlockTree(directives);

    expect(errors).toEqual([]);
    expect(blocks).toHaveLength(1);
    const ifBlock = blocks[0];
    if (ifBlock?.kind !== "if") {
      throw new Error(`Expected an 'if' block, got ${ifBlock?.kind ?? "none"}`);
    }
    expect(ifBlock.branches).toHaveLength(1);
    expect(ifBlock.branches[0]?.condition).toBe("x");
    expect(ifBlock.branches[0]?.contentStart).toBe(2);
    expect(ifBlock.branches[0]?.contentEnd).toBe(3);
  });

  test("if/else block", () => {
    const directives = [
      { kind: "if" as const, expression: "x", paragraphIndex: 0 },
      { kind: "else" as const, expression: "", paragraphIndex: 2 },
      { kind: "endif" as const, expression: "", paragraphIndex: 4 },
    ];
    const { blocks, errors } = parseBlockTree(directives);

    expect(errors).toEqual([]);
    const ifBlock = blocks[0];
    if (ifBlock?.kind !== "if") {
      throw new Error(`Expected an 'if' block, got ${ifBlock?.kind ?? "none"}`);
    }
    expect(ifBlock.branches).toHaveLength(2);
    expect(ifBlock.branches[0]?.condition).toBe("x");
    expect(ifBlock.branches[1]?.condition).toBe(""); // else
  });

  test("if/elif/else block", () => {
    const directives = [
      { kind: "if" as const, expression: "a", paragraphIndex: 0 },
      { kind: "elif" as const, expression: "b", paragraphIndex: 2 },
      { kind: "else" as const, expression: "", paragraphIndex: 4 },
      { kind: "endif" as const, expression: "", paragraphIndex: 6 },
    ];
    const { blocks, errors } = parseBlockTree(directives);

    expect(errors).toEqual([]);
    const ifBlock = blocks[0];
    if (ifBlock?.kind !== "if") {
      throw new Error(`Expected an 'if' block, got ${ifBlock?.kind ?? "none"}`);
    }
    expect(ifBlock.branches).toHaveLength(3);
    expect(ifBlock.branches[0]?.condition).toBe("a");
    expect(ifBlock.branches[1]?.condition).toBe("b");
    expect(ifBlock.branches[2]?.condition).toBe(""); // else
  });

  test("simple for block", () => {
    const directives = [
      {
        kind: "for" as const,
        expression: "sellers",
        paragraphIndex: 0,
      },
      {
        kind: "endfor" as const,
        expression: "",
        paragraphIndex: 3,
      },
    ];
    const { blocks, errors } = parseBlockTree(directives);

    expect(errors).toEqual([]);
    expect(blocks).toHaveLength(1);
    const each = blocks[0];
    if (each?.kind !== "for") {
      throw new Error(`Expected an 'each' block, got ${each?.kind ?? "none"}`);
    }
    expect(each.arrayPath).toBe("sellers");
    expect(each.contentStart).toBe(1);
    expect(each.contentEnd).toBe(3);
  });

  test("unclosed {% if %} reports error", () => {
    const directives = [
      { kind: "if" as const, expression: "x", paragraphIndex: 0 },
    ];
    const { errors } = parseBlockTree(directives);

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("Unclosed");
  });

  test("unclosed {% for %} reports error", () => {
    const directives = [
      {
        kind: "for" as const,
        expression: "items",
        paragraphIndex: 0,
      },
    ];
    const { errors } = parseBlockTree(directives);

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("Unclosed");
  });

  test("orphaned {% endif %} reports error", () => {
    const directives = [
      { kind: "endif" as const, expression: "", paragraphIndex: 5 },
    ];
    const { errors } = parseBlockTree(directives);

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("Orphaned");
  });

  test("mismatched close: {% endfor %} inside {% if %}", () => {
    const directives = [
      { kind: "if" as const, expression: "x", paragraphIndex: 0 },
      {
        kind: "endfor" as const,
        expression: "",
        paragraphIndex: 2,
      },
    ];
    const { errors } = parseBlockTree(directives);

    expect(errors.length).toBeGreaterThan(0);
  });
});

// ── DOM integration: conditionals ────────────────────────

describe("processBlockDirectives — conditionals", () => {
  test("if-true keeps content", () => {
    const xml = WRAP(
      [
        P("Intro"),
        P("{% if has_guarantor %}"),
        P("Guarantor clause"),
        P("{% endif %}"),
        P("Outro"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { has_guarantor: true });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Intro", "Guarantor clause", "Outro"]);
  });

  test("if-false removes content", () => {
    const xml = WRAP(
      [
        P("Intro"),
        P("{% if has_guarantor %}"),
        P("Guarantor clause"),
        P("{% endif %}"),
        P("Outro"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { has_guarantor: false });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Intro", "Outro"]);
  });

  test.each([
    [true, ["Intro", "Consumer clause", "Outro"]],
    [false, ["Intro", "Outro"]],
  ] as const)(
    "a configured condition fills on the boolean alone (%s)",
    (answer, expected) => {
      const xml = WRAP(
        [
          P("Intro"),
          P(
            '{% if buyer_is_a_consumer | checkbox | ai("Is the buyer a consumer?") %}',
          ),
          P("Consumer clause"),
          P("{% endif %}"),
          P("Outro"),
        ].join(""),
      );
      const body = parseBody(xml);
      processBlockDirectives(body, { buyer_is_a_consumer: answer });

      expect(bodyTexts(body)).toEqual([...expected]);
    },
  );

  test("if/else: true branch", () => {
    const xml = WRAP(
      [
        P("{% if is_company %}"),
        P("Company info"),
        P("{% else %}"),
        P("Individual info"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { is_company: true });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Company info"]);
  });

  test("if/else: false branch (else)", () => {
    const xml = WRAP(
      [
        P("{% if is_company %}"),
        P("Company info"),
        P("{% else %}"),
        P("Individual info"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { is_company: false });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Individual info"]);
  });

  test("if/elif/else: first branch", () => {
    const xml = WRAP(
      [
        P('{% if jurisdiction == "CZ" %}'),
        P("Czech clause"),
        P('{% elif jurisdiction == "SK" %}'),
        P("Slovak clause"),
        P("{% else %}"),
        P("ICC clause"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { jurisdiction: "CZ" });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Czech clause"]);
  });

  test("if/elif/else: second branch", () => {
    const xml = WRAP(
      [
        P('{% if jurisdiction == "CZ" %}'),
        P("Czech clause"),
        P('{% elif jurisdiction == "SK" %}'),
        P("Slovak clause"),
        P("{% else %}"),
        P("ICC clause"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { jurisdiction: "SK" });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Slovak clause"]);
  });

  test("if/elif/else: else branch", () => {
    const xml = WRAP(
      [
        P('{% if jurisdiction == "CZ" %}'),
        P("Czech clause"),
        P('{% elif jurisdiction == "SK" %}'),
        P("Slovak clause"),
        P("{% else %}"),
        P("ICC clause"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { jurisdiction: "DE" });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["ICC clause"]);
  });

  test("negation in condition", () => {
    const xml = WRAP(
      [
        P("{% if not is_individual %}"),
        P("Company: {{company_id}}"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { is_individual: false });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Company: {{company_id}}"]);
  });

  test("nested if blocks", () => {
    const xml = WRAP(
      [
        P("{% if is_company %}"),
        P("{% if has_guarantor %}"),
        P("Company with guarantor"),
        P("{% endif %}"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, {
      is_company: true,
      has_guarantor: true,
    });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Company with guarantor"]);
  });

  test("nested if: inner false", () => {
    const xml = WRAP(
      [
        P("{% if is_company %}"),
        P("Company"),
        P("{% if has_guarantor %}"),
        P("With guarantor"),
        P("{% endif %}"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, {
      is_company: true,
      has_guarantor: false,
    });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Company"]);
  });

  test("nested if: outer false removes all", () => {
    const xml = WRAP(
      [
        P("{% if is_company %}"),
        P("{% if has_guarantor %}"),
        P("Guarantor"),
        P("{% endif %}"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, {
      is_company: false,
      has_guarantor: true,
    });

    const texts = bodyTexts(body);
    expect(texts).toEqual([]);
  });

  test("adjacent if blocks", () => {
    const xml = WRAP(
      [
        P("{% if a %}"),
        P("Block A"),
        P("{% endif %}"),
        P("{% if b %}"),
        P("Block B"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { a: true, b: false });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Block A"]);
  });

  test("empty if block (no content paragraphs)", () => {
    const xml = WRAP(
      [P("Before"), P("{% if x %}"), P("{% endif %}"), P("After")].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { x: true });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Before", "After"]);
  });

  test("multi-paragraph content in if", () => {
    const xml = WRAP(
      [
        P("{% if show %}"),
        P("Line 1"),
        P("Line 2"),
        P("Line 3"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { show: true });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Line 1", "Line 2", "Line 3"]);
  });
});

// ── DOM integration: raw-value condition overlay ─────────

// A date field rendered to localized display text (e.g. "13. června 2028")
// must still be compared as its raw ISO value by an ordering condition: the
// condition engine only orders ISO `YYYY-MM-DD` strings, so without the overlay
// `{% if signing_date > "..." %}` would compare the display string and silently
// evaluate false. The overlay is keyed by field path; substitution still uses
// the formatted value in `data`.
describe("processBlockDirectives — raw condition values overlay", () => {
  const DATE_IF = WRAP(
    [
      P('{% if signing_date > "2028-01-01" %}'),
      P("After cutoff"),
      P("{% else %}"),
      P("Before cutoff"),
      P("{% endif %}"),
    ].join(""),
  );

  test("ordering compares the raw ISO date, not the localized display text", () => {
    const body = parseBody(DATE_IF);
    processBlockDirectives(
      body,
      { signing_date: "13. června 2028" },
      { conditionValues: { signing_date: "2028-06-13" } },
    );

    expect(bodyTexts(body)).toEqual(["After cutoff"]);
  });

  test("a raw ISO that fails the comparison takes the else branch", () => {
    const body = parseBody(DATE_IF);
    processBlockDirectives(
      body,
      { signing_date: "13. června 2020" },
      { conditionValues: { signing_date: "2020-06-13" } },
    );

    expect(bodyTexts(body)).toEqual(["Before cutoff"]);
  });

  test("without the overlay the localized string fails to order (regression guard)", () => {
    // Documents the bug the overlay fixes: the display text is not an ISO date,
    // so the ordering comparison is false and the true branch is dropped.
    const body = parseBody(DATE_IF);
    processBlockDirectives(body, { signing_date: "13. června 2028" });

    expect(bodyTexts(body)).toEqual(["Before cutoff"]);
  });

  // End-to-end through the real fill pipeline: applyManifestFillSteps formats
  // the date in place AND stashes its raw ISO under CONDITION_RAW_VALUES; the
  // stash is then read back and drives condition evaluation while substitution
  // sees the formatted value.
  test("applyManifestFillSteps formats the value yet stashes the raw ISO for conditions", async () => {
    const dateField: FieldMeta = {
      path: "signing_date",
      inputType: "date",
      dateFormat: { locale: "cs", style: "long" },
    };
    const values: TemplateData = { signing_date: "2028-06-13" };

    const error = await applyManifestFillSteps({
      values,
      manifest: { fields: [dateField] },
      resolveLookup: () => {
        throw new Error("no lookup field in this manifest");
      },
    });

    expect(error).toBeNull();
    // Substitution value is the localized display text…
    expect(values["signing_date"]).toBe("13. června 2028");
    // …while the raw ISO travels on the map for condition evaluation.
    const overlay = readConditionRawValues(values);
    expect(overlay).toEqual({ signing_date: "2028-06-13" });

    // The same overlay drives condition evaluation against the formatted map.
    const body = parseBody(DATE_IF);
    processBlockDirectives(body, values, { conditionValues: overlay });
    expect(bodyTexts(body)).toEqual(["After cutoff"]);
  });
});

// ── DOM integration: loops ───────────────────────────────

describe("processBlockDirectives — loops", () => {
  test("each with multiple items", () => {
    const xml = WRAP(
      [
        P("Sellers:"),
        P("{% for seller in sellers %}"),
        P("Name: {{ seller.name }}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    const { patchValues } = processBlockDirectives(body, {
      sellers: [{ name: "Alice" }, { name: "Bob" }],
    });

    const texts = bodyTexts(body);
    expect(texts).toHaveLength(3); // "Sellers:" + 2 expanded
    expect(texts[0]).toBe("Sellers:");
    // Expanded placeholders should reference indexed keys
    expect(texts[1]).toContain("__each_sellers_0_name");
    expect(texts[2]).toContain("__each_sellers_1_name");

    // Patch values should have the indexed entries
    expect(patchValues["__each_sellers_0_name"]).toBe("Alice");
    expect(patchValues["__each_sellers_1_name"]).toBe("Bob");
  });

  test("primitive rows share the contract-supported value representation", () => {
    const body = parseBody(
      WRAP(
        [
          P("{% for tag in tags %}"),
          P("{{ tag.value }}"),
          P("{% endfor %}"),
        ].join(""),
      ),
    );
    const { patchValues } = processBlockDirectives(body, {
      tags: ["one", 2, true],
    });

    expect(bodyTexts(body)).toEqual([
      "{{__each_tags_0_value}}",
      "{{__each_tags_1_value}}",
      "{{__each_tags_2_value}}",
    ]);
    expect(patchValues).toMatchObject({
      __each_tags_0: "one",
      __each_tags_0_value: "one",
      __each_tags_1: "2",
      __each_tags_1_value: "2",
      __each_tags_2: "true",
      __each_tags_2_value: "true",
    });
  });

  test("primitive rows expose bare and qualified value conditions", () => {
    const body = parseBody(
      WRAP(
        [
          P("{% for tag in tags %}"),
          P('{% if value == "keep" %}'),
          P("bare {{ tag.value }}"),
          P("{% endif %}"),
          P('{% if tag.value == "keep" %}'),
          P("qualified {{ tag.value }}"),
          P("{% endif %}"),
          P("{% endfor %}"),
        ].join(""),
      ),
    );
    const { patchValues } = processBlockDirectives(body, {
      tags: ["keep", "discard"],
    });

    expect(bodyTexts(body)).toEqual([
      "bare {{__each_tags_0_value}}",
      "qualified {{__each_tags_0_value}}",
    ]);
    expect(patchValues["__each_tags_0_value"]).toBe("keep");
  });

  test("dotted primitive rows expose their qualified value condition", () => {
    const body = parseBody(
      WRAP(
        [
          P("{% for tag in deal.tags %}"),
          P('{% if tag.value == "keep" %}'),
          P("{{ tag.value }}"),
          P("{% endif %}"),
          P("{% endfor %}"),
        ].join(""),
      ),
    );
    const { patchValues } = processBlockDirectives(body, {
      deal: { tags: ["keep", "discard"] },
    });

    expect(bodyTexts(body)).toEqual(["{{__each_deal.tags_0_value}}"]);
    expect(patchValues["__each_deal.tags_0_value"]).toBe("keep");
  });

  test("inner-loop condition compares a row's raw date, not the localized text", () => {
    const xml = WRAP(
      [
        P("{% for item in people %}"),
        P('{% if dob > "2028-01-01" %}'),
        P("After cutoff"),
        P("{% endif %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    // `dob` in `data` is the localized text the date step wrote in for
    // substitution; the raw ISO rides in the condition overlay under the
    // index-qualified path. The loop body's condition must compare the raw ISO.
    processBlockDirectives(
      body,
      { people: [{ dob: "13. června 2028" }, { dob: "1. ledna 2020" }] },
      {
        conditionValues: {
          "people.0.dob": "2028-06-13",
          "people.1.dob": "2020-01-01",
        },
      },
    );

    // Row 0 (2028-06-13 > 2028-01-01) keeps the line; row 1 (2020-01-01) drops
    // it. Comparing the localized text instead would mis-order both.
    expect(bodyTexts(body)).toEqual(["After cutoff"]);
  });

  test("each with zero items removes block", () => {
    const xml = WRAP(
      [
        P("Before"),
        P("{% for item in items %}"),
        P("Item: {{ item.name }}"),
        P("{% endfor %}"),
        P("After"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { items: [] });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Before", "After"]);
  });

  test("each with multi-paragraph body", () => {
    const xml = WRAP(
      [
        P("{% for seller in sellers %}"),
        P("Name: {{ seller.name }}"),
        P("Address: {{ seller.address }}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    const { patchValues } = processBlockDirectives(body, {
      sellers: [
        { name: "Alice", address: "Prague" },
        { name: "Bob", address: "Bratislava" },
      ],
    });

    const texts = bodyTexts(body);
    // 2 items × 2 paragraphs each = 4
    expect(texts).toHaveLength(4);
    expect(patchValues["__each_sellers_0_name"]).toBe("Alice");
    expect(patchValues["__each_sellers_0_address"]).toBe("Prague");
    expect(patchValues["__each_sellers_1_name"]).toBe("Bob");
    expect(patchValues["__each_sellers_1_address"]).toBe("Bratislava");
  });

  test("each with missing array path removes block", () => {
    const xml = WRAP(
      [P("{% for item in missing %}"), P("Content"), P("{% endfor %}")].join(
        "",
      ),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, {});

    const texts = bodyTexts(body);
    expect(texts).toEqual([]);
  });

  test("each preserves formatting", () => {
    // Paragraph with bold run
    const xml = WRAP(
      [
        "<w:p><w:r><w:t>{% for item in items %}</w:t></w:r></w:p>",
        "<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold: {{ item.x }}</w:t></w:r></w:p>",
        "<w:p><w:r><w:t>{% endfor %}</w:t></w:r></w:p>",
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, {
      items: [{ x: "1" }, { x: "2" }],
    });

    const ps = body.getElementsByTagNameNS(W_NS, "p");
    // Both expanded paragraphs should have w:b
    for (const p of ps) {
      const bold = p.getElementsByTagNameNS(W_NS, "b");
      expect(bold.length).toBe(1);
    }
  });
});

// ── Combined: conditionals + loops ───────────────────────

describe("processBlockDirectives — combined", () => {
  test("conditional inside loop", () => {
    const xml = WRAP(
      [
        P("{% for seller in sellers %}"),
        P("{% if seller.is_company %}"),
        P("Company: {{ seller.name }}"),
        P("{% endif %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    const { patchValues } = processBlockDirectives(body, {
      sellers: [
        { name: "Alice Corp", is_company: true },
        { name: "Bob", is_company: false },
      ],
    });

    const texts = bodyTexts(body);
    // Only Alice Corp's company line should survive
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("__each_sellers_0_name");
    expect(patchValues["__each_sellers_0_name"]).toBe("Alice Corp");
  });

  test("loop inside conditional", () => {
    const xml = WRAP(
      [
        P("{% if has_sellers %}"),
        P("Sellers:"),
        P("{% for seller in sellers %}"),
        P("- {{ seller.name }}"),
        P("{% endfor %}"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    const { patchValues } = processBlockDirectives(body, {
      has_sellers: true,
      sellers: [{ name: "Alice" }, { name: "Bob" }],
    });

    const texts = bodyTexts(body);
    expect(texts).toHaveLength(3); // "Sellers:" + 2 items
    expect(patchValues["__each_sellers_0_name"]).toBe("Alice");
    expect(patchValues["__each_sellers_1_name"]).toBe("Bob");
  });

  test("loop inside false conditional is removed", () => {
    const xml = WRAP(
      [
        P("{% if has_sellers %}"),
        P("{% for seller in sellers %}"),
        P("- {{ seller.name }}"),
        P("{% endfor %}"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, {
      has_sellers: false,
      sellers: [{ name: "Alice" }],
    });

    const texts = bodyTexts(body);
    expect(texts).toEqual([]);
  });
});

// ── Edge cases ───────────────────────────────────────────

describe("processBlockDirectives — edge cases", () => {
  test("split runs in directive", () => {
    // Directive text split across multiple w:r/w:t runs
    const xml = WRAP(
      [
        "<w:p><w:r><w:t>{% if </w:t></w:r><w:r><w:t>show %}</w:t></w:r></w:p>",
        P("Visible"),
        P("{% endif %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { show: true });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Visible"]);
  });

  test("no directives is a no-op", () => {
    const xml = WRAP([P("Hello {{name}}"), P("World")].join(""));
    const body = parseBody(xml);
    const { errors } = processBlockDirectives(body, {
      name: "Alice",
    });

    const texts = bodyTexts(body);
    expect(texts).toEqual(["Hello {{name}}", "World"]);
    expect(errors).toEqual([]);
  });

  test("returns structural errors", () => {
    const xml = WRAP(
      [
        P("{% if x %}"),
        P("Content"),
        // Missing {% endif %}
      ].join(""),
    );
    const body = parseBody(xml);
    const { errors } = processBlockDirectives(body, {
      x: true,
    });

    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]?.message).toContain("Unclosed");
  });
});

// ── Loop-scoped clause numbering ─────────────────────────

const markerKeys = (text: string, pattern: RegExp): string[] =>
  [...text.matchAll(pattern)].flatMap((match) => {
    const key = match.groups?.["key"];
    return key === undefined ? [] : [key];
  });

const numKeysOf = (text: string): string[] => markerKeys(text, numPattern());

const refKeysOf = (text: string): string[] => markerKeys(text, refPattern());

describe("processBlockDirectives — loop-scoped num()/ref()", () => {
  test("each iteration gets a distinct num() key; intra-iteration ref() follows it", () => {
    const xml = WRAP(
      [
        P("{% for item in items %}"),
        P("Clause {{ num('item') }}. {{ item.name }} (see {{ ref('item') }})"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, {
      items: [{ name: "A" }, { name: "B" }, { name: "C" }],
    });

    const texts = bodyTexts(body);
    expect(texts).toHaveLength(3);

    const numKeys = texts.flatMap(numKeysOf);
    expect(numKeys).toHaveLength(3);
    expect(new Set(numKeys).size).toBe(3);

    // The rewritten ref in each paragraph targets that paragraph's num key
    for (const text of texts) {
      expect(refKeysOf(text)).toEqual(numKeysOf(text));
    }
  });

  test("ref() to a key defined outside the loop body is left untouched", () => {
    const xml = WRAP(
      [
        P("Clause {{ num('base') }}. Base."),
        P("{% for item in items %}"),
        P("Item {{ num('item') }} under {{ ref('base') }}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { items: [{ x: "1" }, { x: "2" }] });

    const texts = bodyTexts(body);
    // Both expanded paragraphs still reference the shared outer key
    const refKeys = texts.flatMap(refKeysOf);
    expect(refKeys).toEqual(["base", "base"]);
    // While their own num() keys are iteration-scoped and distinct
    const itemNumKeys = texts.flatMap(numKeysOf).filter((k) => k !== "base");
    expect(itemNumKeys).toHaveLength(2);
    expect(new Set(itemNumKeys).size).toBe(2);
  });

  test("sibling loops over the same array never share numbering keys", () => {
    const xml = WRAP(
      [
        P("{% for item in items %}"),
        P("First {{ num('item') }}"),
        P("{% endfor %}"),
        P("{% for item in items %}"),
        P("Second {{ num('item') }}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { items: [{ x: "1" }, { x: "2" }] });

    const numKeys = bodyTexts(body).flatMap(numKeysOf);
    expect(numKeys).toHaveLength(4);
    expect(new Set(numKeys).size).toBe(4);
  });

  test("nested loops compose suffixes so every occurrence is unique", () => {
    const xml = WRAP(
      [
        P("{% for group in groups %}"),
        P("{% for subitem in subitems %}"),
        P("Item {{ num('sub') }}"),
        P("{% endfor %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, {
      groups: [{ subitems: ["a", "b"] }, { subitems: ["c"] }],
    });

    const numKeys = bodyTexts(body).flatMap(numKeysOf);
    expect(numKeys).toHaveLength(3);
    expect(new Set(numKeys).size).toBe(3);
  });

  test("primitive nested loop shorthand keeps patch values scoped per outer row", () => {
    const xml = WRAP(
      [
        P("{% for group in groups %}"),
        P("{% for subitem in subitems %}"),
        P("{{ subitem.value }}"),
        P("{% endfor %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    const { patchValues } = processBlockDirectives(body, {
      groups: [{ subitems: ["first"] }, { subitems: ["second"] }],
    });

    expect(Object.values(patchValues)).toEqual([
      "first",
      "first",
      "second",
      "second",
    ]);
    expect(new Set(Object.keys(patchValues)).size).toBe(4);
    expect(bodyTexts(body)).toEqual([
      "{{__each___each_groups_0_subitems_0_value}}",
      "{{__each___each_groups_1_subitems_0_value}}",
    ]);
  });
});

// ── Word list-numbering integrity ────────────────────────

/** Paragraph carrying a w:numPr (numId omitted = style-inherited). */
const NP = (text: string, numId?: string) => {
  const numIdXml = numId === undefined ? "" : `<w:numId w:val="${numId}"/>`;
  return (
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/>${numIdXml}</w:numPr></w:pPr>` +
    `<w:r><w:t>${text}</w:t></w:r></w:p>`
  );
};

const NUMBERING_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
  `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>` +
  `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>` +
  `<w:num w:numId="2"><w:abstractNumId w:val="99"/></w:num>` +
  `</w:numbering>`;

describe("collectValidNumIds", () => {
  test("resolves the num → abstractNum chain", () => {
    const valid = collectValidNumIds(NUMBERING_XML);
    expect(valid.has("1")).toBe(true);
    // numId 2 points at a missing abstractNum — not resolvable
    expect(valid.has("2")).toBe(false);
    // numId 0 is the explicit "no numbering" override
    expect(valid.has("0")).toBe(true);
  });

  test("without numbering.xml only the explicit zero override is valid", () => {
    const valid = collectValidNumIds(null);
    expect(valid.has("0")).toBe(true);
    expect(valid.has("1")).toBe(false);
  });
});

describe("pruneDanglingNumPr", () => {
  const numPrCounts = (body: slimdom.Element): number[] =>
    body
      .getElementsByTagNameNS(W_NS, "p")
      .map((p) => p.getElementsByTagNameNS(W_NS, "numPr").length);

  test("drops unresolvable numPr, keeps valid / zero / style-inherited ones", () => {
    const xml = WRAP(
      [
        NP("valid", "1"),
        NP("dangling abstract", "2"),
        NP("unknown num", "7"),
        NP("explicit none", "0"),
        NP("style inherited"),
      ].join(""),
    );
    const body = parseBody(xml);
    pruneDanglingNumPr(body, collectValidNumIds(NUMBERING_XML));

    expect(numPrCounts(body)).toEqual([1, 0, 0, 1, 1]);
  });
});

// ── Iteration tokens: {{ loop.index }} / {{ loop.length }} ────────────

describe("processBlockDirectives — iteration tokens", () => {
  test("resolves {{ loop.index }} (1-based) and {{ loop.length }} per item", () => {
    const xml = WRAP(
      [
        P("{% for row in rows %}"),
        P("{{ loop.index }} of {{ loop.length }}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { rows: [{}, {}, {}] });
    expect(bodyTexts(body)).toEqual(["1 of 3", "2 of 3", "3 of 3"]);
  });

  test("empty array removes the block (no tokens emitted)", () => {
    const xml = WRAP(
      [
        P("{% for row in rows %}"),
        P("Item {{ loop.index }}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, { rows: [] });
    expect(bodyTexts(body)).toEqual([]);
  });

  test("{{ loop.index }} composes with an item field placeholder", () => {
    const xml = WRAP(
      [
        P("{% for item in p %}"),
        P("{{ loop.index }}. {{ item.name }}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    const { patchValues } = processBlockDirectives(body, {
      p: [{ name: "Alice" }, { name: "Bob" }],
    });
    // The token resolves immediately; the field becomes a synthetic each-key
    // that value substitution fills later (see patch-template).
    expect(bodyTexts(body)).toEqual([
      "1. {{__each_p_0_name}}",
      "2. {{__each_p_1_name}}",
    ]);
    expect(patchValues["__each_p_0_name"]).toBe("Alice");
    expect(patchValues["__each_p_1_name"]).toBe("Bob");
  });

  test("a filter on a nested loop path keeps that loop's keys per outer item", () => {
    const xml = WRAP(
      [
        P("{% for group in groups %}"),
        P('{% for item in group.items | label("Items") %}'),
        P("{{ item.name }}"),
        P("{% endfor %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    const { patchValues } = processBlockDirectives(body, {
      groups: [{ items: [{ name: "first" }] }, { items: [{ name: "second" }] }],
    });

    // Each outer item's inner loop writes its own keys; sharing them would
    // render the last group's values in every group.
    expect(new Set(Object.keys(patchValues)).size).toBe(
      Object.keys(patchValues).length,
    );
    expect(
      bodyTexts(body).map((text) => patchValues[text.slice(2, -2)]),
    ).toEqual(["first", "second"]);
  });

  test("nested loops: {{ loop.index }}/{{ loop.length }} bind to the innermost loop", () => {
    const xml = WRAP(
      [
        P("{% for group in groups %}"),
        P("G{{ loop.index }}/{{ loop.length }}"),
        P("{% for item in group.items %}"),
        P("I{{ loop.index }}/{{ loop.length }}"),
        P("{% endfor %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const body = parseBody(xml);
    processBlockDirectives(body, {
      groups: [{ items: [{}, {}] }, { items: [{}] }],
    });
    // Outer tokens count groups (2); inner tokens count each group's items.
    expect(bodyTexts(body)).toEqual(["G1/2", "I1/2", "I2/2", "G2/2", "I1/1"]);
  });
});

test("loop output markers spanning Word runs resolve for each row", () => {
  const body = parseBody(
    WRAP(
      `${P(
        "{% for party in parties %}",
      )}<w:p><w:r><w:t>Name: </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>{{ party.</w:t></w:r><w:r><w:t>name }}</w:t></w:r></w:p>${P(
        "{% endfor %}",
      )}`,
    ),
  );
  const { patchValues, errors } = processBlockDirectives(body, {
    parties: [{ name: "Alpha" }, { name: "Beta" }],
  });
  expect(errors).toEqual([]);
  for (const paragraph of body.getElementsByTagNameNS(W_NS, "p")) {
    patchParagraphPlaceholders(paragraph, patchValues);
  }
  expect(bodyTexts(body)).toEqual(["Name: Alpha", "Name: Beta"]);
});

test("a nested loop alias shadows its parent only until the nested loop closes", () => {
  const body = parseBody(
    WRAP(
      [
        P("{% for item in parents %}"),
        P("{{ item.name }}"),
        P("{% for item in children %}"),
        P("{{ item.name }}"),
        P("{% endfor %}"),
        P("{{ item.name }}"),
        P("{% endfor %}"),
      ].join(""),
    ),
  );
  const { patchValues, errors } = processBlockDirectives(body, {
    parents: [{ name: "Parent A" }, { name: "Parent B" }],
    children: [{ name: "Child A" }, { name: "Child B" }],
  });
  expect(errors).toEqual([]);
  for (const paragraph of body.getElementsByTagNameNS(W_NS, "p")) {
    patchParagraphPlaceholders(paragraph, patchValues);
  }
  expect(bodyTexts(body)).toEqual([
    "Parent A",
    "Child A",
    "Child B",
    "Parent A",
    "Parent B",
    "Child A",
    "Child B",
    "Parent B",
  ]);
});

test("nested loop sources resolve before their declared alias shadows the parent", () => {
  const body = parseBody(
    WRAP(
      [
        P("{% for item in roots %}"),
        P("{% for item in item.children %}"),
        P("{% for leaf in item.children %}"),
        P("{{ leaf.name }}"),
        P("{% endfor %}"),
        P("{% endfor %}"),
        P("{% endfor %}"),
      ].join(""),
    ),
  );
  const { patchValues, errors } = processBlockDirectives(body, {
    roots: [{ children: [{ name: "Child", children: [{ name: "Leaf" }] }] }],
  });
  expect(errors).toEqual([]);
  for (const paragraph of body.getElementsByTagNameNS(W_NS, "p")) {
    patchParagraphPlaceholders(paragraph, patchValues);
  }
  expect(bodyTexts(body)).toEqual(["Leaf"]);
});

test.each(["single run", "separate runs"])(
  "inline aliases shadow their enclosing loop and restore it afterwards (%s)",
  (layout) => {
    const body = parseBody(
      WRAP(
        [
          P("{% for item in roots %}"),
          layout === "single run"
            ? P(
                "Before {{ item.name }}: {% for item in item.children %}{{ item.name }}; {% endfor %}After {{ item.name }}",
              )
            : "<w:p><w:r><w:t>Before {{ item.name }}: {% for item in item.children %}</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>{{ item.name }}; </w:t></w:r><w:r><w:t>{% endfor %}After {{ item.name }}</w:t></w:r></w:p>",
          P("{% endfor %}"),
        ].join(""),
      ),
    );
    const values = {
      roots: [
        {
          name: "Parent A",
          children: [{ name: "Child A" }, { name: "Child B" }],
        },
        { name: "Parent B", children: [{ name: "Child C" }] },
      ],
    };
    const processingContext = createDirectiveProcessingContext();
    const { patchValues, errors } = processBlockDirectives(body, values, {
      processingContext,
    });
    expect(
      processInlineConditions(body, values, undefined, { processingContext }),
    ).toEqual([]);
    expect(errors).toEqual([]);
    for (const paragraph of body.getElementsByTagNameNS(W_NS, "p")) {
      patchParagraphPlaceholders(paragraph, patchValues);
    }
    expect(bodyTexts(body)).toEqual([
      "Before Parent A: Child A; Child B; After Parent A",
      "Before Parent B: Child C; After Parent B",
    ]);
  },
);

test("inline loop scope restores outer aliases across generated rows", async () => {
  await assertProperty(
    "inline loop scope restores outer aliases across generated rows",
    fc.property(
      fc.array(
        fc.record({
          name: fc.stringMatching(/^[a-z]{1,8}$/u),
          children: fc.array(
            fc.record({ name: fc.stringMatching(/^[a-z]{1,8}$/u) }),
            { maxLength: 4 },
          ),
        }),
        { maxLength: 4 },
      ),
      (roots) => {
        const body = parseBody(
          WRAP(
            [
              P("{% for item in roots %}"),
              P(
                "{{ item.name }}:{% for item in item.children %}{{ item.name }};{% endfor %}:{{ item.name }}",
              ),
              P("{% endfor %}"),
            ].join(""),
          ),
        );
        const values = { roots };
        const processingContext = createDirectiveProcessingContext();
        const { patchValues, errors } = processBlockDirectives(body, values, {
          processingContext,
        });
        expect(errors).toEqual([]);
        expect(
          processInlineConditions(body, values, undefined, {
            processingContext,
          }),
        ).toEqual([]);
        for (const paragraph of body.getElementsByTagNameNS(W_NS, "p")) {
          patchParagraphPlaceholders(paragraph, patchValues);
        }
        expect(bodyTexts(body)).toEqual(
          roots.map(
            ({ name, children }) =>
              `${name}:${children.map(({ name: child }) => `${child};`).join("")}:${name}`,
          ),
        );
      },
    ),
  );
});
