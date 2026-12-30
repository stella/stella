import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import type { FieldMeta } from "@stll/docx-engine/types";
import { filtersFromFieldConfig } from "@stll/template-conditions";

import { discoverHandler } from "@/api/handlers/templates/discover";
import { fillHandler } from "@/api/handlers/templates/fill";
import { toSafeId } from "@/api/lib/branded-types";
import { deriveManifest } from "@/api/lib/docx/derived-manifest";
import { discoverTemplate } from "@/api/lib/docx/discover-template";
import { extractDocxDocument } from "@/api/lib/docx/extract-text";
import { fillTemplate } from "@/api/lib/docx/patch-template";
import { writeFieldFilters } from "@/api/lib/docx/write-field-filters";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { testRequestBudget } from "@/api/tests/helpers/request-budget";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { readTestJson } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

// ── Helpers ──────────────────────────────────────────────

const WRAP = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<w:document xmlns:w="http://schemas.openxmlformats.org` +
  `/wordprocessingml/2006/main">` +
  `<w:body>${body}</w:body></w:document>`;

const P = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

const makeDocx = async (documentXml: string): Promise<ScannedFile> => {
  const zip = new ZipArchive();
  zip.set("word/document.xml", documentXml);
  zip.set(
    "[Content_Types].xml",
    [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Types xmlns="http://schemas.openxmlformats.org',
      '/package/2006/content-types">',
      '<Default Extension="xml" ContentType="application/xml"/>',
      '<Default Extension="rels"',
      ' ContentType="application/vnd.openxmlformats',
      '-package.relationships+xml"/>',
      "</Types>",
    ].join(""),
  );
  return testDocxFile(await zip.generate({ compression: "store" }));
};

const makeEmptyDocx = async () => makeDocx(WRAP(P("Hello")));

const WRAP_HDR = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<w:hdr xmlns:w="http://schemas.openxmlformats.org` +
  `/wordprocessingml/2006/main">${body}</w:hdr>`;

const WRAP_FTR = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<w:ftr xmlns:w="http://schemas.openxmlformats.org` +
  `/wordprocessingml/2006/main">${body}</w:ftr>`;

/**
 * Create a DOCX with headers and/or footers alongside the
 * main document body.
 */
const REL_NS =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL_NS =
  "http://schemas.openxmlformats.org/package/2006/relationships";

const makeDocxWithParts = async (opts: {
  documentXml: string;
  headers?: Record<string, string>;
  footers?: Record<string, string>;
}): Promise<ScannedFile> => {
  const zip = new ZipArchive();
  const relationships: string[] = [];
  const sectionRefs: string[] = [];
  let nextRId = 1;

  // Wire each header/footer through `document.xml.rels` + a `sectPr`
  // reference, the way Word authors them. `extractDocxText` resolves parts via
  // this wiring and deliberately ignores orphan (unreferenced) parts, so an
  // unwired part would be dropped as a content-leak risk.
  const wire = (
    parts: Record<string, string> | undefined,
    kind: "header" | "footer",
  ): void => {
    for (const [name, xml] of Object.entries(parts ?? {})) {
      zip.set(`word/${name}`, xml);
      const rId = `rId${nextRId++}`;
      relationships.push(
        `<Relationship Id="${rId}" Type="${REL_NS}/${kind}" Target="${name}"/>`,
      );
      sectionRefs.push(`<w:${kind}Reference w:type="default" r:id="${rId}"/>`);
    }
  };
  wire(opts.headers, "header");
  wire(opts.footers, "footer");

  let documentXml = opts.documentXml;
  if (sectionRefs.length > 0) {
    documentXml = documentXml
      .replace("<w:document ", () => `<w:document xmlns:r="${REL_NS}" `)
      .replace(
        "</w:body>",
        () => `<w:sectPr>${sectionRefs.join("")}</w:sectPr></w:body>`,
      );
    zip.set(
      "word/_rels/document.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="${PKG_REL_NS}">${relationships.join("")}</Relationships>`,
    );
  }
  zip.set("word/document.xml", documentXml);
  zip.set(
    "[Content_Types].xml",
    [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Types xmlns="http://schemas.openxmlformats.org',
      '/package/2006/content-types">',
      '<Default Extension="xml" ContentType="application/xml"/>',
      '<Default Extension="rels"',
      ' ContentType="application/vnd.openxmlformats',
      '-package.relationships+xml"/>',
      "</Types>",
    ].join(""),
  );
  return testDocxFile(await zip.generate({ compression: "store" }));
};

const fakeOrgId = toSafeId<"organization">("org_test");
const fakeUserId = toSafeId<"user">("user_test");

const { scopedDb: stubScopedDb, safeDb: stubSafeDb } = createScopedDbMock({
  query: { businessRegistryCredentials: { findMany: async () => [] } },
});

const makeDocxFile = async (docx: ScannedFile) =>
  new File([docx.bytes], "test.docx", { type: DOCX_MIME_TYPE });

const CLIENT_NAME_FIELD: FieldMeta = {
  path: "clientName",
  label: "Client Name",
  inputType: "text",
  required: true,
};

/**
 * The document with each field's configuration authored into the marker that
 * declares it: the DOCX is the only place a template's fields are configured,
 * so a fixture naming a path the document does not carry configures nothing.
 */
const authorFieldMarkers = async (
  docx: ScannedFile,
  fields: readonly FieldMeta[],
): Promise<ScannedFile> => {
  const { file, written } = await writeFieldFilters(
    docx,
    fields.map((field) => ({
      path: field.path,
      filters: filtersFromFieldConfig(field),
    })),
  );
  for (const { path } of fields) {
    if (!written.has(path)) {
      throw new Error(`fixture has no {{${path}}} marker to configure`);
    }
  }
  return file;
};

// ── Discover ─────────────────────────────────────────────

describe("template discover", () => {
  test("discovers placeholders from valid DOCX", async () => {
    const xml = WRAP([P("Name: {{name}}"), P("City: {{city}}")].join(""));
    const buf = await makeDocx(xml);

    const discovered = await discoverTemplate(buf);
    const { fields } = deriveManifest(discovered);

    expect(fields.map((field) => field.path).toSorted()).toEqual([
      "city",
      "name",
    ]);
    expect(discovered.structureErrors).toEqual([]);
  });

  test("returns the configuration the marker's own filters declare", async () => {
    const buf = await authorFieldMarkers(
      await makeDocx(WRAP(P("Client: {{clientName}}"))),
      [CLIENT_NAME_FIELD],
    );

    const { fields } = deriveManifest(await discoverTemplate(buf));

    expect(fields).toEqual([expect.objectContaining(CLIENT_NAME_FIELD)]);
  });

  test("returns empty fields for DOCX with no placeholders", async () => {
    const buf = await makeEmptyDocx();
    const discovered = await discoverTemplate(buf);

    expect(deriveManifest(discovered).fields).toEqual([]);
    expect(discovered.structureErrors).toEqual([]);
  });

  test("discover synthesizes conditions from boolean condition-fields", async () => {
    // The rule is a property of the field, so it is written on the field's own
    // marker; the boolean it declares is what an {% if %} references by name.
    const buf = await authorFieldMarkers(
      await makeDocx(
        WRAP([P("Client: {{clientName}}"), P("{{hasGuarantor}}")].join("")),
      ),
      [
        { path: "clientName", label: "Client Name", inputType: "text" },
        {
          path: "hasGuarantor",
          label: "Has Guarantor?",
          inputType: "boolean",
          condition: "has_guarantor",
        },
      ],
    );
    const file = await makeDocxFile(buf);

    const result = await discoverHandler({
      organizationId: fakeOrgId,
      body: { file },
    });
    const discovered = result.unwrap();
    expect(discovered.conditions).toHaveLength(1);
    expect(discovered.conditions[0]?.name).toBe("hasGuarantor");
    expect(discovered.conditions[0]?.expression).toBe("has_guarantor");
  });

  test("discovers placeholders in headers", async () => {
    const buf = await makeDocxWithParts({
      documentXml: WRAP(P("Body: {{bodyField}}")),
      headers: {
        "header1.xml": WRAP_HDR(P("Client: {{clientName}}")),
      },
    });

    const discovered = await discoverTemplate(buf);
    const names = discovered.placeholders.map((p) => p.name).toSorted();
    expect(names).toEqual(["bodyField", "clientName"]);
    expect(discovered.fields.length).toBe(2);
  });

  test("discovers placeholders in footers", async () => {
    const buf = await makeDocxWithParts({
      documentXml: WRAP(P("Body: {{bodyField}}")),
      footers: {
        "footer1.xml": WRAP_FTR(P("Page {{pageNum}}")),
      },
    });

    const discovered = await discoverTemplate(buf);
    const names = discovered.placeholders.map((p) => p.name).toSorted();
    expect(names).toEqual(["bodyField", "pageNum"]);
  });

  test("deduplicates across body and header", async () => {
    const buf = await makeDocxWithParts({
      documentXml: WRAP(P("Name: {{name}}")),
      headers: {
        "header1.xml": WRAP_HDR(P("Name: {{name}}")),
      },
    });

    const discovered = await discoverTemplate(buf);
    expect(discovered.placeholders.length).toBe(1);
    expect(discovered.placeholders[0]?.name).toBe("name");
    // Count should be 2 (one in body, one in header)
    expect(discovered.placeholders[0]?.count).toBe(2);
  });

  test("discovers from multiple headers and footers", async () => {
    const buf = await makeDocxWithParts({
      documentXml: WRAP(P("Body")),
      headers: {
        "header1.xml": WRAP_HDR(P("{{h1}}")),
        "header2.xml": WRAP_HDR(P("{{h2}}")),
      },
      footers: {
        "footer1.xml": WRAP_FTR(P("{{f1}}")),
      },
    });

    const discovered = await discoverTemplate(buf);
    const names = discovered.placeholders.map((p) => p.name).toSorted();
    expect(names).toEqual(["f1", "h1", "h2"]);
  });
});

// ── Extract text (headers/footers) ───────────────────────

describe("extractDocxDocument with headers and footers", () => {
  test("extracts paragraphs from header, body, footer", async () => {
    const buf = await makeDocxWithParts({
      documentXml: WRAP(P("Body text")),
      headers: {
        "header1.xml": WRAP_HDR(P("Header text")),
      },
      footers: {
        "footer1.xml": WRAP_FTR(P("Footer text")),
      },
    });

    const result = await extractDocxDocument(buf);
    expect(result.paragraphs.length).toBe(3);

    const header = result.paragraphs.find((p) => p.source === "header");
    const body = result.paragraphs.find((p) => p.source === "body");
    const footer = result.paragraphs.find((p) => p.source === "footer");

    expect(header?.text).toBe("Header text");
    expect(body?.text).toBe("Body text");
    expect(footer?.text).toBe("Footer text");
  });

  test("orders headers before body before footers", async () => {
    const buf = await makeDocxWithParts({
      documentXml: WRAP(P("Body")),
      headers: {
        "header1.xml": WRAP_HDR(P("H1")),
      },
      footers: {
        "footer1.xml": WRAP_FTR(P("F1")),
      },
    });

    const result = await extractDocxDocument(buf);
    const sources = result.paragraphs.map((p) => p.source);
    expect(sources).toEqual(["header", "body", "footer"]);
  });

  test("assigns sequential indices across sections", async () => {
    const buf = await makeDocxWithParts({
      documentXml: WRAP([P("Body 1"), P("Body 2")].join("")),
      headers: {
        "header1.xml": WRAP_HDR(P("Header")),
      },
    });

    const result = await extractDocxDocument(buf);
    const indices = result.paragraphs.map((p) => p.index);
    expect(indices).toEqual([0, 1, 2]);
  });
});

// ── Fill ─────────────────────────────────────────────────

describe("template fill", () => {
  test("discovery, extraction and filling follow the same referenced stories", async () => {
    const linked = await makeDocxWithParts({
      documentXml: WRAP(P("Body {{client}}")),
      headers: { "bands/firm.xml": WRAP_HDR(P("Letter {{client}}")) },
      footers: { "footer_lh_1.xml": WRAP_FTR(P("Reference {{reference}}")) },
    });
    const archive = await ZipArchive.read(linked.bytes);
    const unused = WRAP_HDR(P("Old {{client}} {{retired}}"));
    archive.set("word/header1.xml", unused);
    const template = testDocxFile(await archive.generate());
    const discovered = await discoverTemplate(template);
    expect(discovered.placeholders.map(({ name }) => name).toSorted()).toEqual([
      "client",
      "reference",
    ]);
    const filled = await fillTemplate(template, {
      client: "Alba",
      reference: "0042",
    });
    expect(filled.unmatchedPlaceholders).toEqual([]);
    expect(filled.unusedValues).toEqual([]);
    const reopened = await extractDocxDocument(filled.file);
    expect(reopened.paragraphs.map(({ text }) => text).toSorted()).toEqual([
      "Body Alba",
      "Letter Alba",
      "Reference 0042",
    ]);
    const output = await ZipArchive.read(filled.file.bytes);
    expect(await output.entry("word/header1.xml")?.text()).toBe(unused);
  });

  test("fills simple placeholders successfully", async () => {
    const xml = WRAP([P("Name: {{name}}"), P("Date: {{date}}")].join(""));
    const buf = await makeDocx(xml);

    const result = await fillTemplate(buf, {
      name: "Alice",
      date: "2026-01-15",
    });

    expect(result.file.bytes).toBeInstanceOf(ArrayBuffer);
    expect(result.file.bytes.byteLength).toBeGreaterThan(0);

    const zip = await ZipArchive.read(result.file.bytes);
    const docXml = await zip.entry("word/document.xml")?.text();
    expect(docXml).toContain("Alice");
    expect(docXml).toContain("2026-01-15");
    expect(result.unmatchedPlaceholders).toEqual([]);
    expect(result.unusedValues).toEqual([]);
  });

  test("reports unmatched placeholders", async () => {
    const xml = WRAP(
      [P("Name: {{name}}"), P("City: {{city}}"), P("Phone: {{phone}}")].join(
        "",
      ),
    );
    const buf = await makeDocx(xml);

    const result = await fillTemplate(buf, { name: "Alice" });

    expect(result.unmatchedPlaceholders).toContain("city");
    expect(result.unmatchedPlaceholders).toContain("phone");
  });

  test("reports unused values", async () => {
    const xml = WRAP(P("Name: {{name}}"));
    const buf = await makeDocx(xml);

    const result = await fillTemplate(buf, {
      name: "Alice",
      extra: "not used",
    });

    expect(result.unusedValues).toContain("extra");
  });

  test("returns structure errors for mismatched blocks", async () => {
    const xml = WRAP(
      [P("{% if show %}"), P("Content"), P("{% endfor %}")].join(""),
    );
    const buf = await makeDocx(xml);

    const result = await fillTemplate(buf, { show: true });
    expect(result.structureErrors.length).toBeGreaterThan(0);
  });
});

// ── Handler: MIME validation ─────────────────────────────

describe("handler MIME validation", () => {
  const pdfFile = new File(
    [new Uint8Array([0x25, 0x50, 0x44, 0x46])],
    "test.pdf",
    { type: "application/pdf" },
  );

  test("discover rejects non-DOCX file", async () => {
    const result = await discoverHandler({
      organizationId: fakeOrgId,
      body: { file: pdfFile },
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.status).toBe(400);
      expect(result.error.message).toContain("DOCX");
    }
  });

  test("fill rejects non-DOCX file", async () => {
    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: { file: pdfFile, values: "{}" },
    });

    if (!(result instanceof Response)) {
      panic("Expected a fill rejection");
    }
    const resp = result;
    expect(resp.status).toBe(400);
    const body = await readTestJson<{ error: string }>(resp);
    expect(body.error).toContain("DOCX");
  });
});

// ── Handler: fill validation ─────────────────────────────

describe("fill handler validation", () => {
  test("rejects invalid JSON", async () => {
    const buf = await makeEmptyDocx();
    const file = await makeDocxFile(buf);
    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: { file, values: "not json{" },
    });

    if (!(result instanceof Response)) {
      panic("Expected a fill rejection");
    }
    const resp = result;
    expect(resp.status).toBe(400);
    const body = await readTestJson<{ error: string }>(resp);
    expect(body.error).toContain("Invalid JSON");
  });

  test("rejects array as values", async () => {
    const buf = await makeEmptyDocx();
    const file = await makeDocxFile(buf);
    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: { file, values: "[1, 2, 3]" },
    });

    if (!(result instanceof Response)) {
      panic("Expected a fill rejection");
    }
    const resp = result;
    expect(resp.status).toBe(400);
    const body = await readTestJson<{ error: string }>(resp);
    expect(body.error).toContain("object");
  });

  test("rejects null as values", async () => {
    const buf = await makeEmptyDocx();
    const file = await makeDocxFile(buf);
    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: { file, values: "null" },
    });

    if (!(result instanceof Response)) {
      panic("Expected a fill rejection");
    }
    const resp = result;
    expect(resp.status).toBe(400);
    const body = await readTestJson<{ error: string }>(resp);
    expect(body.error).toContain("object");
  });

  test("rejects object with null values", async () => {
    const buf = await makeEmptyDocx();
    const file = await makeDocxFile(buf);
    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: { file, values: '{"name": null}' },
    });

    if (!(result instanceof Response)) {
      panic("Expected a fill rejection");
    }
    const resp = result;
    expect(resp.status).toBe(400);
    const body = await readTestJson<{ error: string }>(resp);
    expect(body.error).toContain("null");
  });

  test("rejects nested null values", async () => {
    const buf = await makeEmptyDocx();
    const file = await makeDocxFile(buf);
    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: {
        file,
        values: '{"person": {"name": null}}',
      },
    });

    if (!(result instanceof Response)) {
      panic("Expected a fill rejection");
    }
    const resp = result;
    expect(resp.status).toBe(400);
    const body = await readTestJson<{ error: string }>(resp);
    expect(body.error).toContain("null");
  });
});

// ── Handler: fill required fields ────────────────────────
// fillHandler backs the raw-upload download route, which — unlike the fill
// service — used to run applyManifestFillSteps/fillTemplate directly with no
// required-field check at all. It must apply the same shared gate
// (collectMissingRequiredFields) as every other real fill.

describe("fill handler required fields", () => {
  const requiredField: FieldMeta = {
    path: "governing_law",
    label: "Governing law",
    required: true,
  };

  test("rejects a download omitting a required field", async () => {
    const buf = await authorFieldMarkers(
      await makeDocx(WRAP(P("Governed by {{governing_law}} law."))),
      [requiredField],
    );
    const file = await makeDocxFile(buf);

    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: { file, values: "{}" },
    });

    if (!(result instanceof Response)) {
      panic("Expected a fill rejection");
    }
    expect(result.status).toBe(400);
    const body = await readTestJson<{
      error: string;
      missingFields: { path: string }[];
    }>(result);
    expect(body.error).toBe("missing_required_fields");
    expect(body.missingFields).toEqual([
      expect.objectContaining({ path: "governing_law" }),
    ]);
  });

  test("rejects a download whose required value is whitespace-only", async () => {
    const buf = await authorFieldMarkers(
      await makeDocx(WRAP(P("Governed by {{governing_law}} law."))),
      [requiredField],
    );
    const file = await makeDocxFile(buf);

    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: { file, values: '{"governing_law": "   "}' },
    });

    if (!(result instanceof Response)) {
      panic("Expected a fill rejection");
    }
    expect(result.status).toBe(400);
    const body = await readTestJson<{ error: string }>(result);
    expect(body.error).toBe("missing_required_fields");
  });

  test("fills a download once the required field is provided", async () => {
    const buf = await authorFieldMarkers(
      await makeDocx(WRAP(P("Governed by {{governing_law}} law."))),
      [requiredField],
    );
    const file = await makeDocxFile(buf);

    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: { file, values: '{"governing_law": "Czech"}' },
    });

    expect(result).toMatchObject({ contentType: DOCX_MIME_TYPE });
  });

  test("rejects when a required loop item field is missing in one row", async () => {
    let buf = await makeDocx(
      WRAP(
        [
          P("{% for person in persons %}"),
          P("{{ person.member }}"),
          P("{% endfor %}"),
        ].join(""),
      ),
    );
    buf = await authorFieldMarkers(buf, [
      { path: "persons.member", label: "Member", required: true },
    ]);
    const file = await makeDocxFile(buf);

    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: {
        file,
        values: JSON.stringify({
          persons: [{ member: "Alice" }, { member: "" }],
        }),
      },
    });

    if (!(result instanceof Response)) {
      panic("Expected a fill rejection");
    }
    expect(result.status).toBe(400);
    const body = await readTestJson<{
      error: string;
      missingFields: { path: string }[];
    }>(result);
    expect(body.error).toBe("missing_required_fields");
    expect(body.missingFields).toEqual([
      expect.objectContaining({ path: "persons.member" }),
    ]);
  });

  test("fills when every row supplies the required loop item field", async () => {
    let buf = await makeDocx(
      WRAP(
        [
          P("{% for person in persons %}"),
          P("{{ person.member }}"),
          P("{% endfor %}"),
        ].join(""),
      ),
    );
    buf = await authorFieldMarkers(buf, [
      { path: "persons.member", label: "Member", required: true },
    ]);
    const file = await makeDocxFile(buf);

    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: {
        file,
        values: JSON.stringify({
          persons: [{ member: "Alice" }, { member: "Bob" }],
        }),
      },
    });

    expect(result).toMatchObject({ contentType: DOCX_MIME_TYPE });
  });
});

// ── Handler: fill diagnostic headers ─────────────────────

describe("fill handler diagnostics", () => {
  test("reports unmatched placeholders", async () => {
    const xml = WRAP([P("{{name}}"), P("{{city}}")].join(""));
    const buf = await makeDocx(xml);
    const file = await makeDocxFile(buf);

    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: { file, values: JSON.stringify({ name: "Alice" }) },
    });

    if (result instanceof Response) {
      panic("Expected a rendered fill");
    }
    expect(result.diagnostics.unmatchedPlaceholders).toContain("city");
  });

  test("reports unused values", async () => {
    const xml = WRAP(P("{{name}}"));
    const buf = await makeDocx(xml);
    const file = await makeDocxFile(buf);

    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: {
        file,
        values: JSON.stringify({ name: "Alice", extra: "unused" }),
      },
    });

    if (result instanceof Response) {
      panic("Expected a rendered fill");
    }
    expect(result.diagnostics.unusedValues).toContain("extra");
  });

  test("reports no diagnostics when everything matches", async () => {
    const xml = WRAP(P("{{name}}"));
    const buf = await makeDocx(xml);
    const file = await makeDocxFile(buf);

    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: {
        file,
        values: JSON.stringify({ name: "Alice" }),
      },
    });

    if (result instanceof Response) {
      panic("Expected a rendered fill");
    }
    expect(result.diagnostics.unmatchedPlaceholders).toEqual([]);
    expect(result.diagnostics.unusedValues).toEqual([]);
    expect(result.diagnostics.structureErrors).toEqual([]);
  });

  test("a directive the renderer could not apply records the fill as partial and reports the directive", async () => {
    const rows: Record<string, unknown>[] = [];
    const { scopedDb, safeDb } = createScopedDbMock({
      query: { businessRegistryCredentials: { findMany: async () => [] } },
      insert: () => ({
        values: async (row: Record<string, unknown>) => {
          rows.push(row);
          await Promise.resolve();
        },
      }),
    });
    const file = await makeDocxFile(
      await makeDocx(WRAP(P("Broken{% if oops %} span without closer."))),
    );

    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb,
      scopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: { file, values: JSON.stringify({ oops: true }) },
    });

    if (result instanceof Response) {
      panic("Expected a rendered fill");
    }
    // An uploaded template is not stored: the analytics row has no template.
    expect(rows).toEqual([
      {
        organizationId: fakeOrgId,
        userId: fakeUserId,
        format: "docx",
        status: "partial",
        unmatchedCount: 0,
        unusedCount: 0,
        structureErrors: [
          expect.objectContaining({
            paragraphIndex: 0,
            directive: "{% if oops %}",
          }),
        ],
      },
    ]);
    expect(result.diagnostics.structureErrors).toMatchObject([
      { paragraphIndex: 0, directive: "{% if oops %}" },
    ]);
  });
});

// ── Handler: fill download stays binary-safe ─────────────

describe("fill handler download response", () => {
  test("prepares the DOCX with its media type and intact ZIP bytes", async () => {
    const xml = WRAP(P("Pełnomocnik: {{name}}"));
    const buf = await makeDocx(xml);
    const file = await makeDocxFile(buf);

    const result = await fillHandler({
      templateSkills: { type: "member" },
      budget: testRequestBudget(),
      safeDb: stubSafeDb,
      scopedDb: stubScopedDb,
      organizationId: fakeOrgId,
      userId: fakeUserId,
      query: {},
      body: {
        file,
        values: JSON.stringify({ name: "Małgorzata Wróblewska-Żak" }),
      },
    });

    if (result instanceof Response) {
      panic("Expected a rendered fill");
    }
    expect(result.contentType).toBe(DOCX_MIME_TYPE);
    expect(result.fileName).toEndWith(".docx");
    const bytes = result.body;
    const zip = await ZipArchive.read(bytes);
    const docXml = await zip.entry("word/document.xml")?.text();
    expect(docXml).toContain("Małgorzata Wróblewska-Żak");
  });
});

// ── Integration: discover → fill round-trip ──────────────

describe("discover → fill round-trip", () => {
  test("discover schema then fill with matching values", async () => {
    const xml = WRAP(
      [
        P("Client: {{client_name}}"),
        P("Date: {{effective_date}}"),
        P("Amount: {{amount}}"),
      ].join(""),
    );
    const buf = await makeDocx(xml);

    // Step 1: discover the schema
    const { fields } = deriveManifest(await discoverTemplate(buf));

    const fieldPaths = fields.map((field) => field.path).toSorted();
    expect(fieldPaths).toEqual(["amount", "client_name", "effective_date"]);

    // Step 2: build values from discovered fields
    const values: Record<string, string> = {};
    for (const field of fields) {
      values[field.path] = `value_for_${field.path}`;
    }

    // Step 3: fill the template
    const result = await fillTemplate(buf, values);

    expect(result.unmatchedPlaceholders).toEqual([]);
    expect(result.unusedValues).toEqual([]);

    const zip = await ZipArchive.read(result.file.bytes);
    const docXml = await zip.entry("word/document.xml")?.text();
    expect(docXml).toContain("value_for_client_name");
    expect(docXml).toContain("value_for_effective_date");
    expect(docXml).toContain("value_for_amount");
  });

  test("discover a configured template then fill it", async () => {
    const buf = await authorFieldMarkers(
      await makeDocx(WRAP(P("Client: {{clientName}}"))),
      [CLIENT_NAME_FIELD],
    );

    const { fields } = deriveManifest(await discoverTemplate(buf));
    expect(fields).toEqual([expect.objectContaining(CLIENT_NAME_FIELD)]);

    const result = await fillTemplate(buf, { clientName: "Acme Corp" });

    const zip = await ZipArchive.read(result.file.bytes);
    const docXml = await zip.entry("word/document.xml")?.text();
    expect(docXml).toContain("Acme Corp");
    // The filled document carries the value, not the configuration that asked
    // for it: no filter chain rides along to the counterparty.
    expect(docXml).not.toContain("label(");
  });
});
