import { describe, expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";
import type { FieldMeta, TemplateManifest } from "@stll/docx-engine/types";
import { filtersFromFieldConfig } from "@stll/template-conditions";

import type {
  TemplateCheckClauseLink,
  TemplateCheckFinding,
} from "@/api/handlers/templates/check-template";
import {
  buildTemplateCheckFindings,
  MAX_CHECK_FINDINGS,
} from "@/api/handlers/templates/check-template";
import { deriveManifest } from "@/api/lib/docx/derived-manifest";
import { discoverClauseSlots } from "@/api/lib/docx/discover-clause-slots";
import { discoverTemplate } from "@/api/lib/docx/discover-template";
import { inspectTemplateDocument } from "@/api/lib/docx/render-template-preview";
import { writeFieldFilters } from "@/api/lib/docx/write-field-filters";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";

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

const emptyManifest: TemplateManifest = {
  version: 1,
  fields: [],
};

type CheckOptions = {
  paragraphs?: string[];
  manifest?: TemplateManifest | null;
  clauseLinks?: TemplateCheckClauseLink[];
};

/** Build a DOCX from paragraphs, run the real discovery machinery on it, and
 *  produce findings against the given manifest and clause links. */
const checkDocument = async ({
  paragraphs = [],
  manifest = emptyManifest,
  clauseLinks = [],
}: CheckOptions): Promise<TemplateCheckFinding[]> => {
  const file = await makeDocx(WRAP(paragraphs.map(P).join("")));
  const [discovered, clauseSlots] = await Promise.all([
    discoverTemplate(file),
    discoverClauseSlots(file),
  ]);
  return buildTemplateCheckFindings({
    discovered,
    manifest,
    clauseSlots,
    clauseLinks,
    paragraphs,
  });
};

const codesOf = (findings: TemplateCheckFinding[]): string[] =>
  findings.map((finding) => finding.code);

const field = (
  path: string,
): { path: string; label: string; inputType: "text" } => ({
  path,
  label: path,
  inputType: "text",
});

// ── Structure errors ─────────────────────────────────────

describe("template check: structure errors", () => {
  test("surfaces an unclosed {% if %} as an error finding", async () => {
    const findings = await checkDocument({
      paragraphs: ["{% if isCorp %}", "Corp clause"],
      manifest: { ...emptyManifest, fields: [field("isCorp")] },
    });

    const structural = findings.filter((f) => f.code === "structureError");
    expect(structural).toHaveLength(1);
    expect(structural[0]?.severity).toBe("error");
    expect(structural[0]?.directive).toContain("{% if");
  });

  test("balanced blocks produce no structure findings", async () => {
    const findings = await checkDocument({
      paragraphs: ["{% if isCorp %}", "Corp clause", "{% endif %}"],
      manifest: { ...emptyManifest, fields: [field("isCorp")] },
    });

    expect(codesOf(findings)).not.toContain("structureError");
  });
});

// ── Invalid (near-miss) markers ──────────────────────────

describe("template check: invalid markers", () => {
  test("flags a near-miss marker that no recognizer sees", async () => {
    const findings = await checkDocument({
      paragraphs: ["Signed by {{my name}} on {{date}}"],
      manifest: { ...emptyManifest, fields: [field("date")] },
    });

    const invalid = findings.filter((f) => f.code === "invalidMarker");
    expect(invalid).toHaveLength(1);
    expect(invalid[0]).toMatchObject({
      code: "invalidMarker",
      severity: "error",
      marker: "{{my name}}",
      paragraphIndex: 0,
    });
  });

  test("table markers are checked per paragraph with the same indices as the preview", async () => {
    const cells = [
      ['{{ project.subject | text | label("Subject") | required }}'],
      ["{{bad name}}", "{{second miss}}"],
      ["{{across"],
      ["cells}}"],
    ];
    const row = cells
      .map((cell) => `<w:tc>${cell.map(P).join("")}</w:tc>`)
      .join("");
    const file = await makeDocx(WRAP(`<w:tbl><w:tr>${row}</w:tr></w:tbl>`));
    const { discovered, clauseSlots, paragraphs } =
      await inspectTemplateDocument(file);
    const texts = paragraphs.map(({ text }) => text);
    expect(texts).toEqual(cells.flat());
    const findings = buildTemplateCheckFindings({
      discovered,
      manifest: deriveManifest(discovered),
      clauseSlots,
      clauseLinks: [],
      paragraphs: texts,
    });
    expect(findings.filter(({ code }) => code === "invalidMarker")).toEqual([
      {
        code: "invalidMarker",
        severity: "error",
        marker: "{{bad name}}",
        paragraphIndex: 1,
      },
      {
        code: "invalidMarker",
        severity: "error",
        marker: "{{second miss}}",
        paragraphIndex: 2,
      },
    ]);
  });

  test("recognized markers produce no invalidMarker finding", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{ clause('NDA') }} {{date}} {% if x %}{% endif %}"],
      manifest: { ...emptyManifest, fields: [field("date")] },
    });

    expect(codesOf(findings)).not.toContain("invalidMarker");
  });

  test("truncates a pathological marker span to a bounded excerpt", async () => {
    const findings = await checkDocument({
      paragraphs: [`{{${"pasted text ".repeat(500)}}}`],
    });

    const invalid = findings.filter((f) => f.code === "invalidMarker");
    expect(invalid).toHaveLength(1);
    const finding = invalid[0];
    if (finding?.code !== "invalidMarker") {
      throw new Error("expected an invalidMarker finding");
    }
    expect(finding.marker.length).toBe(80);
    expect(finding.marker.endsWith("…")).toBe(true);
  });
});

// ── Markers vs. manifest fields ──────────────────────────

describe("template check: markers vs manifest", () => {
  test("flags a marker with no manifest field entry", async () => {
    const findings = await checkDocument({
      paragraphs: ["Name: {{clientName}}"],
    });

    expect(findings).toContainEqual({
      code: "markerWithoutField",
      severity: "warning",
      path: "clientName",
    });
  });

  test("a dotted marker is covered by a manifest entry for its root", async () => {
    const findings = await checkDocument({
      paragraphs: ["Seat: {{company.seat}}"],
      manifest: { ...emptyManifest, fields: [field("company")] },
    });

    expect(codesOf(findings)).not.toContain("markerWithoutField");
  });

  test("flags a manifest field whose marker appears nowhere as a warning", async () => {
    const findings = await checkDocument({
      paragraphs: ["No markers here"],
      manifest: { ...emptyManifest, fields: [field("ghost")] },
    });

    expect(findings).toContainEqual({
      code: "unplacedField",
      severity: "warning",
      path: "ghost",
    });
  });

  test.each([
    [
      "a condition",
      "includeDamages",
      ["{% if includeDamages %}", "Damages.", "{% endif %}"],
    ],
    [
      "a later branch",
      "includeDamages",
      [
        "{% if seat == 'Prague' %}",
        "A",
        "{% elif includeDamages %}",
        "B",
        "{% endif %}",
      ],
    ],
    [
      "a dotted condition",
      "company.isVat",
      ["{% if company.isVat %}", "VAT.", "{% endif %}"],
    ],
    [
      "a repeat",
      "sellers",
      ["{% for seller in sellers %}", "Seller.", "{% endfor %}"],
    ],
  ])("a field only %s reads is not unplaced", async (_, path, paragraphs) => {
    const file = await makeDocx(WRAP(paragraphs.map(P).join("")));
    const discovered = await discoverTemplate(file);
    const manifest = deriveManifest(discovered);
    expect(manifest.fields.map((entry) => entry.path)).toContain(path);

    const findings = await checkDocument({ paragraphs, manifest });

    expect(codesOf(findings)).not.toContain("unplacedField");
  });

  test("a field placed via a dotted marker is not unplaced", async () => {
    const findings = await checkDocument({
      paragraphs: ["Seat: {{company.seat}}"],
      manifest: { ...emptyManifest, fields: [field("company")] },
    });

    expect(codesOf(findings)).not.toContain("unplacedField");
  });
});

// ── Clause slots and links ───────────────────────────────

describe("template check: clause slots", () => {
  test("flags a clause slot with no linked clause", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{ clause('NonCompete') }}"],
    });

    expect(findings).toContainEqual({
      code: "slotWithoutClause",
      severity: "error",
      slotName: "NonCompete",
    });
  });

  test("a link whose clause was deleted does not satisfy the slot", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{ clause('NonCompete') }}"],
      clauseLinks: [{ slotName: "NonCompete", clause: null }],
    });

    expect(codesOf(findings)).toContain("slotWithoutClause");
  });

  test("a live link satisfies the slot", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{ clause('NonCompete') }}"],
      clauseLinks: [{ slotName: "NonCompete", clause: { id: "clause_1" } }],
    });

    expect(codesOf(findings)).not.toContain("slotWithoutClause");
  });

  test("flags a link whose slot name matches no marker", async () => {
    const findings = await checkDocument({
      paragraphs: ["No slots here"],
      clauseLinks: [{ slotName: "Confidentiality", clause: { id: "c1" } }],
    });

    expect(findings).toContainEqual({
      code: "linkWithoutSlot",
      severity: "warning",
      slotName: "Confidentiality",
    });
  });

  test("links without a slot name are ignored", async () => {
    const findings = await checkDocument({
      paragraphs: ["No slots here"],
      clauseLinks: [{ slotName: null, clause: { id: "c1" } }],
    });

    expect(codesOf(findings)).not.toContain("linkWithoutSlot");
  });
});

// ── Field metadata quality ───────────────────────────────

describe("template check: field metadata", () => {
  test("flags missing label and missing input type", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{bare}}"],
      manifest: { ...emptyManifest, fields: [{ path: "bare" }] },
    });

    expect(findings).toContainEqual({
      code: "fieldMissingLabel",
      severity: "warning",
      path: "bare",
    });
    expect(findings).toContainEqual({
      code: "fieldMissingInputType",
      severity: "warning",
      path: "bare",
    });
  });

  test("a whitespace-only label counts as missing", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{bare}}"],
      manifest: {
        ...emptyManifest,
        fields: [{ path: "bare", label: "  ", inputType: "text" }],
      },
    });

    expect(codesOf(findings)).toContain("fieldMissingLabel");
  });

  test("formula fields render no input, so input type is not required", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{rent}} {{total}}"],
      manifest: {
        ...emptyManifest,
        fields: [
          field("rent"),
          { path: "total", label: "Total", formula: "rent * 2" },
        ],
      },
    });

    expect(codesOf(findings)).not.toContain("fieldMissingInputType");
  });

  test("flags a select field with neither options nor optionsFrom", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{currency}}"],
      manifest: {
        ...emptyManifest,
        fields: [{ path: "currency", label: "Currency", inputType: "select" }],
      },
    });

    expect(findings).toContainEqual({
      code: "selectWithoutOptions",
      severity: "error",
      path: "currency",
    });
  });

  test("a select with options or an optionsFrom source passes", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{currency}} {{payer}} {{parties}}"],
      manifest: {
        ...emptyManifest,
        fields: [
          {
            path: "currency",
            label: "Currency",
            inputType: "select",
            options: ["EUR", "CZK"],
          },
          {
            path: "payer",
            label: "Payer",
            inputType: "select",
            optionsFrom: "parties",
          },
          field("parties"),
        ],
      },
    });

    expect(codesOf(findings)).not.toContain("selectWithoutOptions");
  });
});

// ── Formula and condition references ─────────────────────

describe("template check: expression references", () => {
  test("flags a formula referencing an unknown path", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{rent}} {{total}}"],
      manifest: {
        ...emptyManifest,
        fields: [
          field("rent"),
          { path: "total", label: "Total", formula: "rent * bogus" },
        ],
      },
    });

    expect(findings).toContainEqual({
      code: "formulaUnknownPath",
      severity: "error",
      path: "total",
      reference: "bogus",
    });
  });

  test("functions and numeric literals are not flagged as references", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{rent}} {{total}}"],
      manifest: {
        ...emptyManifest,
        fields: [
          field("rent"),
          {
            path: "total",
            label: "Total",
            formula: "min(round(rent * 1.05, 2), 1_000)",
          },
        ],
      },
    });

    expect(codesOf(findings)).not.toContain("formulaUnknownPath");
  });

  test("flags a condition referencing a path that is neither a field nor a condition-field", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{entityType}}"],
      manifest: {
        ...emptyManifest,
        fields: [
          field("entityType"),
          {
            path: "isCorp",
            inputType: "boolean",
            condition: 'entityType == "corp"',
          },
          {
            path: "isBigCorp",
            inputType: "boolean",
            condition: "isCorp and employees > 250",
          },
        ],
      },
    });

    expect(findings).toContainEqual({
      code: "conditionUnknownPath",
      severity: "error",
      conditionName: "isBigCorp",
      reference: "employees",
    });
    // isCorp resolves as a condition-field, entityType as a field, and the
    // string literal "corp" is never treated as a reference.
    const conditionFindings = findings.filter(
      (f) => f.code === "conditionUnknownPath",
    );
    expect(conditionFindings).toHaveLength(1);
  });

  test("a {% if %} referencing a boolean condition-field resolves", async () => {
    // is_corp is a boolean condition-field (a rule, not a marker); the #if
    // references it by path and it must not be flagged as unknown.
    const findings = await checkDocument({
      paragraphs: ["{{entityType}}", "{% if is_corp %}", "Corp", "{% endif %}"],
      manifest: {
        ...emptyManifest,
        fields: [
          field("entityType"),
          {
            path: "is_corp",
            label: "Corp?",
            inputType: "boolean",
            condition: 'entityType == "corp"',
          },
        ],
      },
    });

    expect(codesOf(findings)).not.toContain("conditionUnknownPath");
  });

  test("a condition-field's own rule is validated for unknown paths", async () => {
    const findings = await checkDocument({
      paragraphs: ["{{entityType}}"],
      manifest: {
        ...emptyManifest,
        fields: [
          field("entityType"),
          {
            path: "is_big",
            label: "Big?",
            inputType: "boolean",
            condition: "employees > 250",
          },
        ],
      },
    });

    expect(findings).toContainEqual({
      code: "conditionUnknownPath",
      severity: "error",
      conditionName: "is_big",
      reference: "employees",
    });
  });

  test("discovery-inferred condition drivers count as known paths", async () => {
    // hasGuarantor never appears as a {{marker}} but drives an #if block, so
    // discovery registers it as a boolean field.
    const findings = await checkDocument({
      paragraphs: [
        "{% if hasGuarantor %}",
        "Guarantor: {{name}}",
        "{% endif %}",
      ],
      manifest: {
        ...emptyManifest,
        fields: [field("name")],
      },
    });

    expect(codesOf(findings)).not.toContain("conditionUnknownPath");
  });
});

// ── Bounds and manifest round-trip ───────────────────────

describe("template check: bounds", () => {
  test("caps findings at MAX_CHECK_FINDINGS", async () => {
    const fields = Array.from({ length: MAX_CHECK_FINDINGS + 50 }, (_, i) => ({
      path: `ghost${i}`,
    }));
    const findings = await checkDocument({
      paragraphs: ["No markers"],
      manifest: { ...emptyManifest, fields },
    });

    expect(findings.length).toBe(MAX_CHECK_FINDINGS);
  });

  test("a real document's derived manifest leaves no marker uncovered", async () => {
    const declared: FieldMeta[] = [
      { path: "clientName", label: "Client Name", inputType: "text" },
    ];
    const { file } = await writeFieldFilters(
      await makeDocx(
        WRAP([P("Client: {{clientName}}"), P("{{scope}}")].join("")),
      ),
      declared.map((declaredField) => ({
        path: declaredField.path,
        filters: filtersFromFieldConfig(declaredField),
      })),
    );

    const [discovered, clauseSlots] = await Promise.all([
      discoverTemplate(file),
      discoverClauseSlots(file),
    ]);
    const findings = buildTemplateCheckFindings({
      discovered,
      manifest: deriveManifest(discovered),
      clauseSlots,
      clauseLinks: [],
      paragraphs: ["Client: {{clientName}}", "{{scope}}"],
    });

    // The unconfigured {{scope}} marker still draws its own findings, so the
    // fixture reaches the check.
    expect(findings.map(({ code }) => code)).toEqual([
      "fieldMissingLabel",
      "fieldMissingInputType",
    ]);
    // The manifest is read from the markers, so a field cannot be unplaced and
    // a marker cannot be uncovered: the coverage findings only ever fire on a
    // manifest assembled beside the document.
    expect(
      findings.filter(
        ({ code }) => code === "unplacedField" || code === "markerWithoutField",
      ),
    ).toEqual([]);
  });
});
