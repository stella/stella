import { describe, expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";
import { evaluateCondition } from "@stll/template-conditions";

import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { wireTemplateStories } from "@/api/tests/helpers/template-stories";

import { deriveManifest } from "./derived-manifest";
import { discoverTemplate } from "./discover-template";

// ── Helpers ──────────────────────────────────────────────

const makeDocx = async (documentXml: string): Promise<ScannedFile> => {
  const zip = new ZipArchive();
  zip.set("word/document.xml", documentXml);
  zip.set(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
</Types>`,
  );
  return testDocxFile(await zip.generate({ compression: "store" }));
};

const WRAP = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>${body}</w:body></w:document>`;

const P = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const TC = (...paragraphs: string[]) => `<w:tc>${paragraphs.join("")}</w:tc>`;
const TR = (...cells: string[]) => `<w:tr>${cells.join("")}</w:tr>`;
const TBL = (...rows: string[]) => `<w:tbl>${rows.join("")}</w:tbl>`;

// ── Tests ────────────────────────────────────────────────

describe("discoverTemplate", () => {
  test("plain placeholders inferred as string fields", async () => {
    const xml = WRAP([P("Name: {{name}}"), P("City: {{city}}")].join(""));
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    expect(result.placeholders).toEqual([
      { name: "city", count: 1 },
      { name: "name", count: 1 },
    ]);

    const nameField = result.fields.find((f) => f.path === "name");
    expect(nameField).toBeDefined();
    expect(nameField?.kind).toBe("string");

    expect(result.structureErrors).toEqual([]);
  });

  test("conditional infers boolean field", async () => {
    const xml = WRAP(
      [
        P("{% if has_guarantor %}"),
        P("Guarantor clause"),
        P("{% endif %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const field = result.fields.find((f) => f.path === "has_guarantor");
    expect(field).toBeDefined();
    expect(field?.kind).toBe("boolean");
  });

  test("conditional with comparison infers string field", async () => {
    const xml = WRAP(
      [
        P('{% if jurisdiction == "CZ" %}'),
        P("Czech clause"),
        P("{% endif %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const field = result.fields.find((f) => f.path === "jurisdiction");
    expect(field).toBeDefined();
    expect(field?.kind).toBe("string");
  });

  test("inline-only condition infers its boolean driver", async () => {
    const xml = WRAP(
      P("Buyer{% if has_spouse %} and their spouse{% endif %} hereby agrees."),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    expect(result.fields.find((field) => field.path === "has_spouse")).toEqual({
      path: "has_spouse",
      kind: "boolean",
      count: 1,
    });
  });

  test("inline condition discovery shares the canonical operator grammar", async () => {
    const xml = WRAP(P('{% if "admin" in roles %}Administrator{% endif %}'));
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    expect(result.fields).toEqual([
      { path: "roles", kind: "string", count: 1 },
    ]);
  });

  test("inline parse errors are part of template discovery", async () => {
    const xml = WRAP(P("Buyer {% if has_spouse %} and spouse"));
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    expect(result.structureErrors).toEqual([
      expect.objectContaining({
        directive: "{% if has_spouse %}",
        paragraphIndex: 0,
        source: "body",
      }),
    ]);
  });

  test("loop infers array field with item fields", async () => {
    const xml = WRAP(
      [
        P("{% for seller in sellers %}"),
        P("{{ seller.name }}, {{ seller.address }}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const field = result.fields.find((f) => f.path === "sellers");
    expect(field).toBeDefined();
    expect(field?.kind).toBe("array");
    expect(field?.itemFields).toBeDefined();

    const itemPaths = field?.itemFields?.map((f) => f.path);
    expect(itemPaths).toContain("name");
    expect(itemPaths).toContain("address");
  });

  test("inline static loop infers its array input", async () => {
    const xml = WRAP(
      P("Parties: {% for party in parties %}party; {% endfor %}"),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    expect(result.fields.find((field) => field.path === "parties")).toEqual({
      path: "parties",
      kind: "array",
      count: 1,
    });
  });

  test("inline primitive loop exposes its value item field", async () => {
    const xml = WRAP(
      P("Tags: {% for tag in tags %}{{ tag.value }}, {% endfor %}"),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    expect(result.fields.find((field) => field.path === "tags")).toEqual({
      path: "tags",
      itemAliases: ["tag"],
      kind: "array",
      count: 1,
      itemFields: [{ path: "value", kind: "string", count: 1 }],
    });
  });

  test("an inline loop nested in another is an array of its own", async () => {
    const xml = WRAP(
      P(
        "{% for group in groups %}{{ group.title }}: " +
          "{% for item in group.items %}{{ item.name }}, {% endfor %}" +
          "{% endfor %}",
      ),
    );
    const result = await discoverTemplate(await makeDocx(xml));

    expect(result.fields.find((field) => field.path === "groups")).toEqual({
      path: "groups",
      itemAliases: ["group"],
      kind: "array",
      count: 1,
      itemFields: [
        { path: "items.name", kind: "string", count: 1 },
        { path: "title", kind: "string", count: 1 },
      ],
    });
    expect(
      result.fields.find((field) => field.path === "groups.items"),
    ).toEqual({
      path: "groups.items",
      itemAliases: ["item"],
      kind: "array",
      count: 1,
      itemFields: [{ path: "name", kind: "string", count: 1 }],
    });
    // The inner item is not a field of its own: the loop alias names the
    // array's items, and the manifest speaks the array path.
    expect(
      result.fields.find((field) => field.path === "item"),
    ).toBeUndefined();
    expect(result.placeholders).toContainEqual({
      name: "groups.items.name",
      count: 1,
    });
  });

  test("inline loops inside block rows inherit the enclosing row path", async () => {
    const xml = WRAP(
      [
        P("{% for group in groups %}"),
        P("Items: {% for item in items %}{{ item.name }}, {% endfor %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const result = await discoverTemplate(await makeDocx(xml));

    expect(
      result.fields.find((field) => field.path === "items"),
    ).toBeUndefined();
    expect(
      result.fields.find((field) => field.path === "groups.items"),
    ).toEqual({
      path: "groups.items",
      itemAliases: ["item"],
      kind: "array",
      count: 1,
      itemFields: [{ path: "name", kind: "string", count: 1 }],
    });
    expect(result.placeholders).toContainEqual({
      name: "groups.items.name",
      count: 1,
    });
  });

  test("nested block loop shorthand inherits the enclosing row path", async () => {
    const xml = WRAP(
      [
        P("{% for group in groups %}"),
        P("{{ group.title }}"),
        P("{% for item in items %}"),
        P("{{ item.name }}"),
        P("{% endfor %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const result = await discoverTemplate(await makeDocx(xml));

    expect(
      result.fields.find((field) => field.path === "items"),
    ).toBeUndefined();
    expect(
      result.fields.find((field) => field.path === "groups.items"),
    ).toEqual({
      path: "groups.items",
      itemAliases: ["item"],
      kind: "array",
      count: 1,
      itemFields: [{ path: "name", kind: "string", count: 1 }],
    });
    expect(result.placeholders).toContainEqual({
      name: "groups.items.name",
      count: 1,
    });
  });

  test("condition-only paths join repeated row fields", async () => {
    const xml = WRAP(
      [
        P("{% for seller in sellers %}"),
        P("{{ seller.name }}{% if seller.is_company %} Ltd{% endif %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const sellers = result.fields.find((field) => field.path === "sellers");
    expect(sellers?.itemFields?.map((field) => field.path).toSorted()).toEqual([
      "is_company",
      "name",
    ]);
  });

  test("block conditions nested in loops join repeated row fields", async () => {
    const xml = WRAP(
      [
        P("{% for seller in sellers %}"),
        P("{{ seller.name }}"),
        P("{% if is_company %}"),
        P("Company"),
        P("{% endif %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const sellers = result.fields.find((field) => field.path === "sellers");
    expect(sellers?.itemFields?.map((field) => field.path).toSorted()).toEqual([
      "is_company",
      "name",
    ]);
  });

  test("preserves dotted primitive loop roots", async () => {
    const xml = WRAP(
      [
        P("{% for tag in deal.tags %}"),
        P("{{ tag.value }}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    expect(result.fields.find((field) => field.path === "deal.tags")).toEqual({
      path: "deal.tags",
      itemAliases: ["tag"],
      kind: "array",
      count: 2,
      itemFields: [{ path: "value", kind: "string", count: 1 }],
    });
  });

  test("preserves dotted condition-only inputs", async () => {
    const xml = WRAP(
      [
        P("{% if client.has_spouse %}"),
        P("Spouse details"),
        P("{% endif %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    expect(
      result.fields.find((field) => field.path === "client.has_spouse"),
    ).toEqual({
      path: "client.has_spouse",
      kind: "boolean",
      count: 1,
    });
  });

  test("nested loops expose condition inputs at every inherited row scope", async () => {
    const xml = WRAP(
      [
        P("{% for group in groups %}"),
        P("{% for item in group.items %}"),
        P("{% if group_enabled and group.is_master %}"),
        P("Item"),
        P("{% endif %}"),
        P("{% endfor %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const groups = result.fields.find((field) => field.path === "groups");
    const items = result.fields.find((field) => field.path === "groups.items");
    expect(groups?.itemFields?.map((field) => field.path).toSorted()).toEqual([
      "group_enabled",
      "is_master",
    ]);
    expect(items?.itemFields?.map((field) => field.path)).toEqual([
      "group_enabled",
    ]);
  });

  test("nested object path infers object field", async () => {
    const xml = WRAP(
      [
        P("Company: {{company.name}}"),
        P("ID: {{company.registration_number}}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const field = result.fields.find((f) => f.path === "company");
    expect(field).toBeDefined();
    expect(field?.kind).toBe("object");

    // Dotted placeholders should appear in placeholders list
    const names = result.placeholders.map((p) => p.name);
    expect(names).toContain("company.name");
    expect(names).toContain("company.registration_number");
  });

  test("mixed template with conditionals, loops, and placeholders", async () => {
    const xml = WRAP(
      [
        P("Contract: {{contract_date}}"),
        P("{% if has_guarantor %}"),
        P("Guarantor: {{guarantor_name}}"),
        P("{% endif %}"),
        P("{% for seller in sellers %}"),
        P("Seller: {{ seller.name }}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    // Placeholders
    const placeholderNames = result.placeholders.map((p) => p.name);
    expect(placeholderNames).toContain("contract_date");
    expect(placeholderNames).toContain("guarantor_name");
    expect(placeholderNames).toContain("sellers.name");

    // Fields
    const fieldMap = new Map(result.fields.map((f) => [f.path, f]));
    expect(fieldMap.get("contract_date")?.kind).toBe("string");
    expect(fieldMap.get("has_guarantor")?.kind).toBe("boolean");
    expect(fieldMap.get("guarantor_name")?.kind).toBe("string");
    expect(fieldMap.get("sellers")?.kind).toBe("array");
  });

  test("structure errors for unclosed blocks", async () => {
    const xml = WRAP(
      [
        P("{% if x %}"),
        P("Content"),
        // Missing {% endif %}
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    expect(result.structureErrors.length).toBeGreaterThan(0);
    expect(result.structureErrors[0]?.message).toContain("Unclosed");
  });

  test("empty template returns empty results", async () => {
    const xml = WRAP(P("Just text, no templates."));
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    expect(result.placeholders).toEqual([]);
    expect(result.fields).toEqual([]);
    expect(result.structureErrors).toEqual([]);
  });

  test("multiple occurrences counted correctly", async () => {
    const xml = WRAP(
      [P("{{name}} and {{name}} again"), P("Also {{name}}")].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const nameP = result.placeholders.find((p) => p.name === "name");
    expect(nameP?.count).toBe(3);
  });

  // ── visibleWhen inference ──────────────────────────────

  test("field inside #if gets visibleWhen", async () => {
    const xml = WRAP(
      [P("{% if isUK %}"), P("Number: {{uk_number}}"), P("{% endif %}")].join(
        "",
      ),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const ukField = result.fields.find((f) => f.path === "uk_number");
    expect(ukField).toBeDefined();
    expect(ukField?.visibleWhen).toBe("isUK");
  });

  test("fields inside inline branches get visibleWhen", async () => {
    const xml = WRAP(
      P(
        "{% if has_spouse %}{{spouse.name}}{% else %}{{single_name}}{% endif %}",
      ),
    );
    const result = await discoverTemplate(await makeDocx(xml));

    expect(
      result.fields.find((field) => field.path === "spouse.name")?.visibleWhen,
    ).toBe("has_spouse");
    expect(
      result.fields.find((field) => field.path === "single_name")?.visibleWhen,
    ).toBe("not has_spouse");
  });

  test("inline visibility composes with its enclosing block", async () => {
    const xml = WRAP(
      [
        P("{% if is_person %}"),
        P("{% if has_spouse %}{{spouse.name}}{% endif %}"),
        P("{% endif %}"),
      ].join(""),
    );
    const result = await discoverTemplate(await makeDocx(xml));

    expect(
      result.fields.find((field) => field.path === "spouse.name")?.visibleWhen,
    ).toBe("is_person and has_spouse");
  });

  test("field outside #if has no visibleWhen", async () => {
    const xml = WRAP(
      [
        P("{{name}}"),
        P("{% if isUK %}"),
        P("{{uk_number}}"),
        P("{% endif %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const nameField = result.fields.find((f) => f.path === "name");
    expect(nameField?.visibleWhen).toBeUndefined();
  });

  test("field in both inside and outside has no visibleWhen", async () => {
    const xml = WRAP(
      [
        P("{{name}}"),
        P("{% if isUK %}"),
        P("{{name}} again"),
        P("{% endif %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const nameField = result.fields.find((f) => f.path === "name");
    expect(nameField?.visibleWhen).toBeUndefined();
  });

  test("field in {% else %} gets negated visibleWhen", async () => {
    const xml = WRAP(
      [
        P("{% if isUK %}"),
        P("{{uk_number}}"),
        P("{% else %}"),
        P("{{other_number}}"),
        P("{% endif %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const otherField = result.fields.find((f) => f.path === "other_number");
    expect(otherField?.visibleWhen).toBe("not isUK");
  });

  test("field in {% elif %} gets compound visibleWhen", async () => {
    const xml = WRAP(
      [
        P("{% if isUK %}"),
        P("{{uk_field}}"),
        P("{% elif isDE %}"),
        P("{{de_field}}"),
        P("{% endif %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const deField = result.fields.find((f) => f.path === "de_field");
    expect(deField?.visibleWhen).toBe("not isUK and isDE");
  });

  test("nested #if combines conditions with and", async () => {
    const xml = WRAP(
      [
        P("{% if isUK %}"),
        P("{% if hasLicense %}"),
        P("{{license_number}}"),
        P("{% endif %}"),
        P("{% endif %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const field = result.fields.find((f) => f.path === "license_number");
    expect(field?.visibleWhen).toBe("isUK and hasLicense");
  });

  test("condition driver field has no visibleWhen", async () => {
    const xml = WRAP(
      [P("{% if isUK %}"), P("{{uk_number}}"), P("{% endif %}")].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    // isUK is a boolean used in conditions, not a
    // placeholder — it should have no visibleWhen
    const isUKField = result.fields.find((f) => f.path === "isUK");
    expect(isUKField?.visibleWhen).toBeUndefined();
  });

  test("else after elif gets full negation", async () => {
    const xml = WRAP(
      [
        P("{% if isUK %}"),
        P("{{uk_field}}"),
        P("{% elif isDE %}"),
        P("{{de_field}}"),
        P("{% else %}"),
        P("{{other_field}}"),
        P("{% endif %}"),
      ].join(""),
    );
    const docx = await makeDocx(xml);
    const result = await discoverTemplate(docx);

    const otherField = result.fields.find((f) => f.path === "other_field");
    expect(otherField?.visibleWhen).toBe("not isUK and not isDE");
  });
});

describe("template authoring warnings", () => {
  const codesOf = (warnings: readonly { code: string }[]): string[] =>
    warnings.map(({ code }) => code);

  test("a loop placeholder written without its item prefix is reported", async () => {
    const xml = WRAP(
      [
        P("{% for attorney in attorneys %}"),
        P("{{name}}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const result = await discoverTemplate(await makeDocx(xml));

    // The fault the warning is about: `name` lands as a top-level scalar and
    // the loop learns no item field, so every repeated row fills blank.
    expect(result.fields.find((f) => f.path === "name")?.kind).toBe("string");
    expect(
      result.fields.find((f) => f.path === "attorneys")?.itemFields,
    ).toBeUndefined();

    expect(result.warnings).toEqual([
      {
        code: "unaliased_item_path",
        path: "name",
        message: expect.stringContaining("{% for attorney in attorneys %}"),
        hint: "Write {{ attorney.name }} to fill it from each attorneys item.",
      },
    ]);
  });

  test("an inline loop scopes its own placeholders", async () => {
    const unprefixed = WRAP(
      P("{% for attorney in attorneys %} {{name}} {% endfor %}"),
    );
    const prefixed = WRAP(
      P("{% for attorney in attorneys %} {{ attorney.name }} {% endfor %}"),
    );

    expect(
      codesOf((await discoverTemplate(await makeDocx(unprefixed))).warnings),
    ).toEqual(["unaliased_item_path"]);
    expect((await discoverTemplate(await makeDocx(prefixed))).warnings).toEqual(
      [],
    );
  });

  test("a nested loop accepts either the declared or the qualified path", async () => {
    const xml = WRAP(
      [
        P("{% for contract in contracts %}"),
        P("{% for item in items %}"),
        P("{{ contract.items.name }}"),
        P("{% endfor %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const result = await discoverTemplate(await makeDocx(xml));

    expect(result.warnings).toEqual([]);
  });

  test("a placeholder outside every loop is not an item-path warning", async () => {
    const xml = WRAP(
      [
        P("{{client.name}}"),
        P("{% for attorney in attorneys %}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const result = await discoverTemplate(await makeDocx(xml));

    expect(result.warnings).toEqual([]);
  });

  test("a placeholder that misses the loop alias is reported", async () => {
    const xml = WRAP(
      [
        P("{% for attorney in attorneys %}"),
        P("{{this.name}}"),
        P("{% endfor %}"),
      ].join(""),
    );
    const result = await discoverTemplate(await makeDocx(xml));

    expect(result.warnings).toEqual([
      {
        code: "unaliased_item_path",
        path: "this.name",
        message: expect.stringContaining("{% for attorney in attorneys %}"),
        hint: "Write {{ attorney.this.name }} to fill it from each attorneys item.",
      },
    ]);
  });

  test("old-dialect and unsupported tags are reported with their replacement", async () => {
    const xml = WRAP(
      [
        P("{% for attorney in attorneys %}"),
        P("{{ attorney.name }}"),
        P("{{#each attorneys}}"),
        P("{% set x = 1 %}"),
      ].join(""),
    );
    const result = await discoverTemplate(await makeDocx(xml));

    expect(codesOf(result.warnings)).toEqual([
      "legacy_marker",
      "unsupported_tag",
    ]);
    expect(result.warnings.map(({ path }) => path)).toEqual([
      "{{#each attorneys}}",
      "{% set x = 1 %}",
    ]);
  });

  test("bracket indexing is reported", async () => {
    const xml = WRAP(P("{{attorneys[0].name}}"));
    const result = await discoverTemplate(await makeDocx(xml));

    // Bracket syntax is not a placeholder at all: it survives into the filled
    // document verbatim, which is what the warning is for.
    expect(result.placeholders).toEqual([]);
    expect(result.warnings).toEqual([
      {
        code: "bracket_index",
        path: "{{attorneys[0].name}}",
        message: expect.stringContaining("brackets"),
        hint: expect.stringContaining("{% for item in items %}"),
      },
    ]);
  });

  test("a marker split across paragraphs is reported", async () => {
    const split = WRAP([P("Name: {{name"), P("}}")].join(""));
    const whole = WRAP(P("Name: {{name}}"));

    expect(
      codesOf((await discoverTemplate(await makeDocx(split))).warnings),
    ).toEqual(["split_marker", "split_marker"]);
    expect((await discoverTemplate(await makeDocx(whole))).warnings).toEqual(
      [],
    );
  });

  test("condition expressions expose the paths they read", async () => {
    const xml = WRAP(
      [
        P("{% if has_guarantor %}"),
        P("{{guarantor.name}}"),
        P("{% endif %}"),
      ].join(""),
    );
    const result = await discoverTemplate(await makeDocx(xml));

    expect(result.conditionPaths).toEqual(["has_guarantor"]);
  });
});

describe("row-form block markers", () => {
  test("a loop opened and closed across one row's cells is discovered whole", async () => {
    const rowForm = WRAP(
      TBL(
        TR(TC(P("Deliverable")), TC(P("Fee"))),
        TR(
          TC(P("{% for deliverable in deliverables %}{{ deliverable.item }}")),
          TC(P("{{ deliverable.fee }}{% endfor %}")),
        ),
      ),
    );
    const ownParagraphForm = WRAP(
      TBL(
        TR(TC(P("Deliverable")), TC(P("Fee"))),
        TR(
          TC(
            P("{% for deliverable in deliverables %}"),
            P("{{ deliverable.item }}"),
          ),
          TC(P("{{ deliverable.fee }}"), P("{% endfor %}")),
        ),
      ),
    );
    const result = await discoverTemplate(await makeDocx(rowForm));

    expect(result.structureErrors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(
      result.fields.find((field) => field.path === "deliverables"),
    ).toEqual({
      path: "deliverables",
      itemAliases: ["deliverable"],
      kind: "array",
      count: 2,
      itemFields: [
        { path: "fee", kind: "string", count: 1 },
        { path: "item", kind: "string", count: 1 },
      ],
    });
    // The two placements are the same template, so they discover the same schema.
    expect(result).toEqual(
      await discoverTemplate(await makeDocx(ownParagraphForm)),
    );
  });

  test("a row condition across one row's cells discovers its driver", async () => {
    const xml = WRAP(
      TBL(
        TR(
          TC(P("{% if penalty %}Late fee")),
          TC(P("{{penalty_amount}}{% endif %}")),
        ),
      ),
    );
    const result = await discoverTemplate(await makeDocx(xml));

    expect(result.structureErrors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.conditionPaths).toEqual(["penalty"]);
    expect(
      result.fields.find((field) => field.path === "penalty_amount")
        ?.visibleWhen,
    ).toBe("penalty");
  });
});

test("derived manifests cache every distinct clause slot target from template content", async () => {
  const zip = new ZipArchive();
  zip.set(
    "word/document.xml",
    WRAP(
      [
        P('{{ clause("Terms") }}'),
        P('{{ clause("Terms", "v2") }}'),
        P('{{ clause("Terms") }}'),
      ].join(""),
    ),
  );
  zip.set(
    "word/header1.xml",
    `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${P(
      '{{ clause("Header", "latest") }}',
    )}</w:hdr>`,
  );
  await wireTemplateStories(zip);
  const file = testDocxFile(await zip.generate({ compression: "store" }));
  const manifest = deriveManifest(await discoverTemplate(file));
  expect(manifest.clauseSlots).toEqual([
    { name: "Terms", versionModifier: undefined, patchKey: "@clause:Terms" },
    { name: "Terms", versionModifier: "v2", patchKey: "@clause:Terms:v2" },
    {
      name: "Header",
      versionModifier: "latest",
      patchKey: "@clause:Header:latest",
    },
  ]);
});

test("an item field carries every enclosing inline branch", async () => {
  const discovered = await discoverTemplate(
    await makeDocx(
      WRAP(
        P(
          "Lead {% for p in persons %}{% if show %}{% if p.vip %}{{ p.title | required }}{% endif %}{% endif %}{% endfor %}",
        ),
      ),
    ),
  );
  const persons = discovered.fields.find((field) => field.path === "persons");
  const title = persons?.itemFields?.find((field) => field.path === "title");
  expect(title?.visibleWhen).toBeDefined();
  if (title?.visibleWhen === undefined) {
    throw new TypeError("Expected an item branch condition");
  }
  for (const show of [false, true]) {
    for (const vip of [false, true]) {
      expect(evaluateCondition(title.visibleWhen, { show, p: { vip } })).toBe(
        show && vip,
      );
    }
  }
  expect(discovered.renderedFieldPaths?.scoped).toContain("persons.title");
});

test("sibling loops expose each array's local alias and branch", async () => {
  const discovered = await discoverTemplate(
    await makeDocx(
      WRAP(
        P(
          "Lead {% for p in persons %}{% if p.vip %}{{ p.name | required }}{% endif %}{% endfor %}; {% for p in buyers %}{% if p.vip %}{{ p.name | required }}{% endif %}{% endfor %}",
        ),
      ),
    ),
  );
  for (const path of ["persons", "buyers"]) {
    const array = discovered.fields.find((field) => field.path === path);
    expect(array?.itemAliases).toEqual(["p"]);
    expect(
      array?.itemFields?.find((field) => field.path === "name")?.visibleWhen,
    ).toBe("p.vip");
    expect(array?.itemFields?.map((field) => field.path)).toContain("vip");
  }
  expect(discovered.renderedFieldPaths?.scoped).toEqual([
    "buyers.name",
    "persons.name",
  ]);
});
