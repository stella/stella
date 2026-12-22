import { describe, expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";
import type { FieldMeta } from "@stll/docx-engine/types";
import {
  arrayFiltersFromFieldConfig,
  filtersFromFieldConfig,
} from "@stll/template-conditions";

import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { wireTemplateStories } from "@/api/tests/helpers/template-stories";

import { discoverTemplate } from "./discover-template";
import { writeFieldFilters } from "./write-field-filters";

const WRAP = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>${body}</w:body></w:document>`;

const P = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

/** A paragraph whose text is split across runs, which is what Word produces
 *  the moment an author edits inside a marker. */
const splitP = (parts: readonly string[]) =>
  `<w:p>${parts.map((part) => `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${part}</w:t></w:r>`).join("")}</w:p>`;

const makeDocx = async (
  paragraphs: readonly string[],
  extra: Readonly<Record<string, string>> = {},
): Promise<ScannedFile> => {
  const zip = new ZipArchive();
  zip.set("word/document.xml", WRAP(paragraphs.join("")));
  for (const [path, xml] of Object.entries(extra)) {
    zip.set(path, xml);
  }
  await wireTemplateStories(zip);
  return testDocxFile(await zip.generate({ compression: "store" }));
};

const documentXml = async (file: ScannedFile): Promise<string> => {
  const zip = await ZipArchive.read(file.bytes);
  const entry = zip.entry("word/document.xml");
  if (!entry) {
    throw new Error("no main document part");
  }
  return await entry.text();
};

const rewrite = (field: FieldMeta) => ({
  path: field.path,
  filters: filtersFromFieldConfig(field),
});

describe("writing a configuration into the document", () => {
  test("a plain marker gains the chain its field declares", async () => {
    const docx = await makeDocx([P("Deposit: {{ deposit }}")]);
    const { file, written } = await writeFieldFilters(docx, [
      rewrite({
        path: "deposit",
        inputType: "number",
        label: "Kaution",
        required: true,
      }),
    ]);

    expect(written).toEqual(new Set(["deposit"]));
    expect(await documentXml(file)).toContain(
      '{{ deposit | number | label("Kaution") | required }}',
    );
  });

  test("every occurrence of the path is rewritten, in every part", async () => {
    const header =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `${P("{{ client }}")}</w:hdr>`;
    const docx = await makeDocx([P("{{ client }}"), P("and {{ client }}")], {
      "word/header1.xml": header,
    });

    const { file } = await writeFieldFilters(docx, [
      rewrite({ path: "client", label: "Client" }),
    ]);

    const zip = await ZipArchive.read(file.bytes);
    const body = await documentXml(file);
    const headerXml = await zip.entry("word/header1.xml")?.text();
    expect(body.match(/label\("Client"\)/gu)).toHaveLength(2);
    expect(headerXml).toContain('{{ client | label("Client") }}');
  });

  test("a marker split across runs keeps its formatting", async () => {
    const docx = await makeDocx([splitP(["Fee: {{ fe", "e }} due"])]);
    const { file } = await writeFieldFilters(docx, [
      rewrite({ path: "fee", inputType: "number" }),
    ]);

    const xml = await documentXml(file);
    expect(xml).toContain("{{ fee | number }}");
    expect(xml).toContain("<w:b/>");
    const discovered = await discoverTemplate(file);
    expect(discovered.documentFields).toEqual([
      { path: "fee", inputType: "number" },
    ]);
  });

  test("a loop item is addressed by the path the manifest speaks", async () => {
    const docx = await makeDocx([
      P("{% for attorney in attorneys %}"),
      P("{{ attorney.name }}"),
      P("{% endfor %}"),
    ]);

    const { file, written } = await writeFieldFilters(docx, [
      rewrite({ path: "attorneys.name", label: "Full name" }),
    ]);

    expect(written).toEqual(new Set(["attorneys.name"]));
    // The marker keeps the alias the body wrote: renaming it would move the
    // field out of the loop.
    expect(await documentXml(file)).toContain(
      '{{ attorney.name | label("Full name") }}',
    );
  });

  test("a repeat's own filters land on the opener, keeping its placement", async () => {
    const docx = await makeDocx([
      P("{%p for item in items %}"),
      P("{{ item.name }}"),
      P("{%p endfor %}"),
    ]);

    const { file, written } = await writeFieldFilters(docx, [
      {
        path: "items",
        filters: arrayFiltersFromFieldConfig({
          path: "items",
          label: "Items",
          // A value filter has no meaning on a repeat, and the array writer is
          // derived from the same list the reader refuses them with.
          inputType: "number",
          validation: { minItems: 1, maxItems: 5 },
        }),
      },
    ]);

    expect(written).toEqual(new Set(["items"]));
    expect(await documentXml(file)).toContain(
      '{%p for item in items | label("Items") | min_items(1) | max_items(5) %}',
    );
  });

  test("asking for what the markers already say returns the same bytes", async () => {
    const docx = await makeDocx([
      P('{{ deposit | number | label("Kaution") }}'),
    ]);
    const field: FieldMeta = {
      path: "deposit",
      inputType: "number",
      label: "Kaution",
    };

    const { file, written } = await writeFieldFilters(docx, [rewrite(field)]);

    expect(written).toEqual(new Set(["deposit"]));
    expect(file).toBe(docx);
  });

  test("a path the document does not carry is not reported as written", async () => {
    const docx = await makeDocx([P("{{ deposit }}")]);
    const { written } = await writeFieldFilters(docx, [
      rewrite({ path: "missing", label: "Nope" }),
    ]);

    expect(written).toEqual(new Set());
  });

  test("the rewritten document discovers the configuration it was given", async () => {
    const docx = await makeDocx([
      P("{{ deposit }} {{ signed_on }}"),
      P("{% for attorney in attorneys %}"),
      P("{{ attorney.name }}"),
      P("{% endfor %}"),
    ]);
    const fields: FieldMeta[] = [
      { path: "deposit", inputType: "number", required: true },
      {
        path: "signed_on",
        inputType: "date",
        dateFormat: { locale: "cs", style: "long" },
      },
      { path: "attorneys.name", label: "Full name", hint: "As in the ID" },
    ];

    const { file } = await writeFieldFilters(docx, fields.map(rewrite));
    const discovered = await discoverTemplate(file);

    expect(discovered.structureErrors).toEqual([]);
    expect(discovered.documentFields).toEqual([
      { path: "attorneys.name", label: "Full name", hint: "As in the ID" },
      {
        path: "deposit",
        inputType: "number",
        required: true,
        validation: { required: true },
      },
      {
        path: "signed_on",
        inputType: "date",
        dateFormat: { locale: "cs", style: "long" },
      },
    ]);
  });

  test("rewriting an already configured marker replaces its chain", async () => {
    const docx = await makeDocx([P('{{ deposit | text | label("Old") }}')]);
    const { file } = await writeFieldFilters(docx, [
      rewrite({ path: "deposit", inputType: "number", label: "New" }),
    ]);

    const xml = await documentXml(file);
    expect(xml).toContain('{{ deposit | number | label("New") }}');
    expect(xml).not.toContain("Old");
  });

  test("a lookup on a field the document never prints rides its renderings", async () => {
    const docx = await makeDocx([P("{{ company.name }} — {{ company.krs }}")]);
    const lookup = {
      registry: "krs" as const,
      formats: [
        { key: "name", template: "[name]" },
        { key: "krs", template: "[krs]" },
      ],
    };

    const { file, written } = await writeFieldFilters(docx, [
      {
        path: "company.name",
        declares: "company",
        filters: filtersFromFieldConfig({ path: "company", lookup }),
      },
      {
        path: "company.krs",
        declares: "company",
        filters: filtersFromFieldConfig({ path: "company", lookup }),
      },
    ]);

    // The rewrite is reported against the field it configures, not the marker
    // that happens to carry it.
    expect(written).toEqual(new Set(["company"]));
    const discovered = await discoverTemplate(file);
    expect(discovered.structureErrors).toEqual([]);
    expect(discovered.documentFields).toEqual([{ path: "company", lookup }]);
  });

  test("two renderings that configure one field differently name both", async () => {
    const docx = await makeDocx([
      P('{{ company.name | lookup("krs", name="[name]") }}'),
      P('{{ company.krs | lookup("krs", krs="[krs]") }}'),
    ]);

    const discovered = await discoverTemplate(docx);

    expect(discovered.structureErrors).toHaveLength(1);
    const [error] = discovered.structureErrors;
    expect(error?.message).toContain("paragraph 1");
    expect(error?.message).toContain("paragraph 2");
    expect(error?.message).toContain("configured twice");
  });

  test("a rule is written into every tag that reads its path", async () => {
    const docx = await makeDocx([
      P("{% if is_company %}"),
      P("A company clause."),
      P("{% elif is_company %}"),
      P("{% endif %}"),
    ]);

    const { file, written } = await writeFieldFilters(
      docx,
      [],
      [{ path: "is_company", expression: "kind == 'company'", filters: [] }],
    );

    expect(written).toEqual(new Set(["is_company"]));
    const xml = await documentXml(file);
    expect(xml).toContain("{% if kind == 'company' %}");
    expect(xml).toContain("{% elif kind == 'company' %}");
  });

  test("a question the document only asks carries its chain on the tag", async () => {
    const docx = await makeDocx([
      P("{% if buyer_is_a_consumer %}"),
      P("Consumer clause."),
      P("{% endif %}"),
    ]);

    const { file, written } = await writeFieldFilters(
      docx,
      [],
      [
        {
          path: "buyer_is_a_consumer",
          expression: undefined,
          filters: [
            { name: "checkbox", args: [] },
            {
              name: "label",
              args: [{ kind: "positional", value: "Buyer is a consumer" }],
            },
          ],
        },
      ],
    );

    expect(written).toEqual(new Set(["buyer_is_a_consumer"]));
    expect(await documentXml(file)).toContain(
      '{% if buyer_is_a_consumer | checkbox | label("Buyer is a consumer") %}',
    );
  });

  test("a tag carrying an expression already is left alone", async () => {
    const docx = await makeDocx([
      P("{% if kind == 'company' %}"),
      P("{% endif %}"),
    ]);

    const { file, written } = await writeFieldFilters(
      docx,
      [],
      [{ path: "is_company", expression: "kind == 'person'", filters: [] }],
    );

    expect(written).toEqual(new Set());
    expect(file).toBe(docx);
  });
});
