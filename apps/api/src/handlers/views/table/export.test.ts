import { panic, Result } from "better-result";
import { describe, expect, mock, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import { ZipArchive } from "@stll/docx-core/zip";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import type { JustificationContent } from "@/api/db/schema";
import type { PropertyTool } from "@/api/db/schema-validators";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import type { QueryEntityResult } from "@/api/lib/entities/query-entities";
import * as entityQuery from "@/api/lib/entities/query-entities";
import { LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { ViewLayout } from "@/api/lib/views-schema";
import { buildExportColumns } from "@/api/lib/views/export-columns";
import {
  formatExportDate,
  formatFieldContent,
} from "@/api/lib/views/export-format";
import {
  buildCsvExport,
  buildDocxExport,
  buildExportTable,
  buildXlsxExport,
  sanitizeSpreadsheetText,
  SPREADSHEET_EXPORT_LIMITS,
} from "@/api/lib/views/table-export";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

import handler from "./export";

const manualTool: PropertyTool = { version: 1, type: "manual-input" };
const aiTool: PropertyTool = {
  version: 1,
  type: "ai-model",
  prompt: "Extract",
};

const exportLink = {
  baseUrl: "https://app.example.test",
  workspaceId: "ws-1",
  viewId: "view-1",
};

const exportOptions = (
  justificationByFieldId = new Map<string, JustificationContent>(),
) => ({ link: exportLink, justificationByFieldId });

const flagFillColors = {
  "needs-review": "FFFEF3E2",
  important: "FFECF3FE",
  "follow-up": "FFF4EEFE",
  contradiction: "FFFDECEC",
  verified: "FFE3F8EF",
} as const;

const cellFlagIds = [
  "needs-review",
  "important",
  "follow-up",
  "contradiction",
  "verified",
] as const;

type TestCellStyle = "default" | (typeof cellFlagIds)[number];

const textCell = (
  value: string,
  style: TestCellStyle = "default",
): { type: "text"; value: string; style: TestCellStyle } => ({
  type: "text",
  value,
  style,
});

const hasInvalidXmlTextChar = (value: string): boolean => {
  for (const char of value) {
    const codePoint = char.codePointAt(0);
    if (
      codePoint !== undefined &&
      codePoint < 0x20 &&
      codePoint !== 0x09 &&
      codePoint !== 0x0a &&
      codePoint !== 0x0d
    ) {
      return true;
    }
  }
  return false;
};

const sanitizeSpreadsheetCellForTest = (value: string): string =>
  sanitizeSpreadsheetText(value, SPREADSHEET_EXPORT_LIMITS.cellTextChars);

const tableLayout = (
  partial: Partial<Extract<ViewLayout, { type: "table" }>> = {},
): Extract<ViewLayout, { type: "table" }> => ({
  version: 1,
  type: "table",
  filters: [],
  sorts: [],
  hiddenProperties: [],
  calculations: [],
  columnOrder: [],
  columnPinning: [],
  ...partial,
});

const entity = (
  fields: QueryEntityResult["fields"],
  partial: Partial<QueryEntityResult> = {},
): QueryEntityResult => ({
  entityId: "entity-1",
  workspaceId: "workspace-1",
  workspaceName: "Test matter",
  workspaceColor: null,
  kind: "document",
  name: "Document",
  parentId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  createdBy: "Alice",
  createdByUserId: "user-1",
  createdByImage: null,
  createdByDeletedAt: null,
  version: 3,
  currentVersionReference: null,
  updatedAt: "2026-01-02T00:00:00.000Z",
  status: null,
  priority: null,
  listItemType: null,
  dueDate: null,
  agendaKind: "task",
  startAt: null,
  endAt: null,
  occurredAt: null,
  remindAt: null,
  allDay: false,
  timeZone: null,
  location: null,
  onlineMeetingUrl: null,
  availability: null,
  sensitivity: null,
  organizer: null,
  attendees: null,
  recurrence: null,
  agendaSource: "manual",
  externalSource: null,
  externalId: null,
  externalChangeKey: null,
  externalICalUid: null,
  readOnly: false,
  sortOrder: null,
  activeEditBy: null,
  cellMetadata: [],
  assignees: [],
  fields,
  ...partial,
});

type DownloadTableOptions = { matterName?: string; missing?: boolean };

const downloadTable = async (
  format: "csv" | "docx" | "xlsx",
  total: number,
  { matterName = "Lease review", missing = false }: DownloadTableOptions = {},
) => {
  const workspaceId = toSafeId<"workspace">("workspace-1");
  const viewId = toSafeId<"workspaceView">("leases");
  const { safeDb, scopedDb } = createScopedDbMock({
    select: () => createSelectQueryMock([{ layout: tableLayout() }]),
    query: {
      workspaceViews: {
        findFirst: async () => ({
          id: viewId,
          name: "Lease review",
          layout: tableLayout(),
        }),
      },
      workspaces: { findFirst: async () => ({ name: matterName }) },
      properties: { findMany: async () => [] },
    },
  });
  const query = spyOn(entityQuery, "queryEntities").mockImplementation(
    async ({ limit }) => {
      const windowRows = Array.from(
        { length: Math.min(total, limit) },
        (_, index) => ({
          id: toSafeId<"entity">(`lease-${String(index + 1)}`),
          kind: "entity" as const,
          cursorValues: [],
        }),
      );
      return Result.ok({
        windowRows,
        cursorValuesByEntityId: new Map(),
        entities: windowRows
          .slice(missing ? 1 : 0)
          .map(({ id }) =>
            entity([], { entityId: id, createdBy: id, name: id }),
          ),
      });
    },
  );
  try {
    const audit = mock(() => {});
    const response = await handler.handler(
      asTestRaw<Parameters<typeof handler.handler>[0]>({
        workspaceId,
        params: { workspaceId, viewId },
        query: { format },
        safeDb,
        scopedDb,
        recordAuditEvent: auditRecorderDouble(audit),
        user: { id: toSafeId<"user">("reviewer") },
        session: { activeOrganizationId: toSafeId<"organization">("firm") },
        memberRole: sessionMemberRole("owner"),
        request: new Request(
          `https://app.example.test/v1/views/workspace-1/view/leases/export?format=${
            format
          }`,
        ),
        route:
          "/v1/views/:workspaceId/view/:viewId/export" satisfies ApiRoutePath,
        set: { headers: {} },
      }),
    );
    return { response, audit };
  } finally {
    query.mockRestore();
  }
};

describe("table export", () => {
  test("downloads every row at the exact limit and records one download", async () => {
    const { response, audit } = await downloadTable(
      "csv",
      LIMITS.exportRowLimit,
    );
    if (!(response instanceof Response)) {
      panic("Expected a complete CSV download");
    }
    const csv = await response.text();
    expect(csv.trimEnd().split("\n")).toHaveLength(LIMITS.exportRowLimit + 1);
    expect(csv).toContain(`lease-${String(LIMITS.exportRowLimit)}`);
    expect(audit).toHaveBeenCalledTimes(1);
  });

  for (const format of ["csv", "xlsx", "docx"] as const) {
    test(`refuses an incomplete ${format} without recording a download`, async () => {
      const { response, audit } = await downloadTable(
        format,
        LIMITS.exportRowLimit + 1,
      );
      expect(response).toMatchObject({ code: 413 });
      expect(audit).not.toHaveBeenCalled();
    });
  }

  test("does not export a partial review when a document disappears during the read", async () => {
    const { response, audit } = await downloadTable("csv", 2, {
      missing: true,
    });
    expect(response).toMatchObject({ code: 409 });
    expect(audit).not.toHaveBeenCalled();
  });

  test.each(["csv", "xlsx", "docx"] as const)(
    "a matter named after a company downloads as a %s file",
    async (format) => {
      const { response } = await downloadTable(format, 1, {
        matterName: "Alfa s.r.o.",
      });
      if (!(response instanceof Response)) {
        panic("Expected a table download");
      }
      expect(response.headers.get("content-disposition")).toBe(
        `attachment; filename="Alfa s.r.o.${format}"`,
      );
    },
  );

  test("adds List columns and values for task-scoped tables", () => {
    const columns = buildExportColumns(
      tableLayout({
        filters: [
          {
            type: "predicate",
            operand: { type: "kind" },
            op: "in",
            value: ["task"],
          },
        ],
      }),
      [],
    );
    const table = buildExportTable(
      columns,
      [
        entity([], {
          kind: "task",
          name: "Confirm signing authority",
          listItemType: "requirement",
          status: "in_review",
          priority: "high",
          dueDate: "2026-07-20",
        }),
      ],
      "en",
      {
        link: {
          baseUrl: "https://example.test",
          workspaceId: "workspace-1",
          viewId: "view-1",
        },
        justificationByFieldId: new Map(),
      },
    );

    expect(columns.slice(0, 5).map((column) => column.header)).toEqual([
      "Name",
      "Type",
      "Status",
      "Priority",
      "Due date",
    ]);
    expect(table.rows.at(0)?.slice(0, 5)).toMatchObject([
      { value: "Confirm signing authority" },
      { value: "requirement" },
      { value: "in review" },
      { value: "high" },
      { value: "Jul 20, 2026" },
    ]);
  });

  test("applies table order after hidden columns", () => {
    const columns = buildExportColumns(
      tableLayout({
        hiddenProperties: ["p3", "_updated-at"],
        calculations: [],
        columnOrder: [
          "_version",
          "p2",
          "missing",
          "p2",
          "p3",
          "_updated-at",
          "p1",
        ],
      }),
      [
        { id: "p1", name: "A", tool: manualTool },
        { id: "p2", name: "B", tool: manualTool },
        { id: "p3", name: "C", tool: manualTool },
      ],
    );

    expect(columns.map((column) => column.header)).toEqual([
      "Version",
      "B",
      "A",
      "Author",
    ]);
  });

  test("formats field content for export", () => {
    expect(
      formatFieldContent(
        {
          version: 1,
          type: "multi-select",
          value: ["Urgent", "Client"],
        },
        "en",
      ),
    ).toBe("Urgent, Client");
    expect(
      formatFieldContent(
        {
          version: 1,
          type: "int",
          value: 1200,
          currency: "EUR",
        },
        "en",
      ),
    ).toBe("€1,200");
    expect(
      formatFieldContent(
        {
          version: 1,
          type: "date",
          value: "2026-01-02T00:00:00.000Z",
        },
        "en",
      ),
    ).toBe("Jan 2, 2026");
    expect(formatFieldContent({ version: 1, type: "pending" }, "en")).toBe("");
  });

  test("formats metadata dates for human export", () => {
    expect(formatExportDate("2026-01-02T00:00:00.000Z", "en")).toBe(
      "Jan 2, 2026",
    );
    expect(formatExportDate("2026-01-02T00:00:00.000Z", "cs")).toBe(
      "2. 1. 2026",
    );
  });

  test("csv escapes delimiters and neutralizes spreadsheet formulas", () => {
    const columns = buildExportColumns(tableLayout(), [
      { id: "p1", name: "Matter, name", tool: manualTool },
    ]);
    const table = buildExportTable(
      columns,
      [
        entity([
          {
            id: "field-1",
            entityId: "entity-1",
            propertyId: "p1",
            content: {
              version: 1,
              type: "text",
              value: '=HYPERLINK("https://example.com")',
            },
          },
        ]),
      ],
      "en",
      exportOptions(),
    );

    expect(buildCsvExport(table)).toBe(
      '"Matter, name",Author,Last updated,Version\n"\t=HYPERLINK(""https://example.com"")",Alice,"Jan 2, 2026",3',
    );
  });

  test("csv neutralizes line-feed prefixed formulas", () => {
    expect(
      buildCsvExport({
        columns: [
          {
            type: "property",
            id: "p1",
            propertyId: "p1",
            header: "Value",
          },
        ],
        rows: [[textCell("\n=cmd|' /C calc'!A0")]],
      }),
    ).toBe("Value\n\"\t\n=cmd|' /C calc'!A0\"");
  });

  test("builds a plain DOCX containing a real Word table", async () => {
    const bytes = await buildDocxExport({
      columns: [
        { type: "property", id: "name", propertyId: "name", header: "Name" },
        {
          type: "property",
          id: "terms",
          propertyId: "terms",
          header: "Terms & notes",
        },
      ],
      rows: [
        [textCell("Acme"), textCell("Line 1\nLine <2>")],
        [textCell("Beta"), textCell("Net 30")],
      ],
    });
    const zip = await ZipArchive.read(bytes);
    const documentXml = await zip.entry("word/document.xml")?.text();

    expect(zip.entry("[Content_Types].xml")).toBeDefined();
    expect(zip.entry("_rels/.rels")).toBeDefined();
    expect(documentXml).toContain("<w:tbl>");
    expect(documentXml).toContain("<w:tblHeader/>");
    expect(documentXml).toContain("Terms &amp; notes");
    expect(documentXml).toContain("Line &lt;2&gt;");
    expect(documentXml).toContain("<w:br/>");
    expect(documentXml?.match(/<w:tr>/gu)).toHaveLength(3);
  });

  test("DOCX cells strip invalid XML controls and normalize line endings", async () => {
    const bytes = await buildDocxExport({
      columns: [
        { type: "property", id: "notes", propertyId: "notes", header: "Notes" },
      ],
      rows: [[textCell("First\u0000\r\nSecond\rThird")]],
    });
    const zip = await ZipArchive.read(bytes);
    const documentXml = await zip.entry("word/document.xml")?.text();

    expect(documentXml).toContain("First");
    expect(documentXml).not.toContain("\u0000");
    expect(documentXml).not.toContain("\r");
    expect(documentXml?.match(/<w:br\/>/gu)).toHaveLength(2);
  });

  test("xlsx stores cells as escaped inline strings", async () => {
    const bytes = await buildXlsxExport({
      columns: [
        {
          type: "property",
          id: "p1",
          propertyId: "p1",
          header: "Name",
        },
      ],
      rows: [[textCell('=1+1 & "quoted" <tag>')]],
    });
    const zip = await ZipArchive.read(bytes);
    const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();

    expect(sheet).toContain('t="inlineStr"');
    expect(sheet).not.toContain("<f>");
    expect(sheet).toContain("=1+1 &amp; &quot;quoted&quot; &lt;tag&gt;");
  });

  test("xlsx stores integer currency fields as numeric cells", async () => {
    const columns = buildExportColumns(tableLayout(), [
      { id: "p1", name: "Claim value", tool: manualTool },
    ]);
    const table = buildExportTable(
      columns,
      [
        entity([
          {
            id: "field-1",
            entityId: "entity-1",
            propertyId: "p1",
            content: {
              version: 1,
              type: "int",
              value: 875_000,
              currency: "EUR",
            },
          },
        ]),
      ],
      "en",
      exportOptions(),
    );

    const bytes = await buildXlsxExport(table);
    const zip = await ZipArchive.read(bytes);
    const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();
    const styles = await zip.entry("xl/styles.xml")?.text();

    expect(sheet).toMatch(/<c r="A2" s="\d+"><v>875000<\/v><\/c>/u);
    expect(sheet).not.toContain('t="inlineStr"><is><t>€875,000</t>');
    expect(styles).toContain('formatCode="&quot;€&quot;#,##0"');
  });

  test("spreadsheet text sanitizer strips invalid XML and caps text", () => {
    const oversized = `ok\u0000bad${"x".repeat(
      SPREADSHEET_EXPORT_LIMITS.cellTextChars + 10,
    )}`;
    const sanitized = sanitizeSpreadsheetText(
      oversized,
      SPREADSHEET_EXPORT_LIMITS.cellTextChars,
    );

    expect(sanitized).not.toContain("\u0000");
    expect(Array.from(sanitized)).toHaveLength(
      SPREADSHEET_EXPORT_LIMITS.cellTextChars,
    );
    expect(sanitized.endsWith("\n[truncated]")).toBe(true);
  });

  test("xlsx cuts a cell and its note to the same limit", async () => {
    const over = "x".repeat(SPREADSHEET_EXPORT_LIMITS.cellTextChars + 1);
    const bytes = await buildXlsxExport({
      columns: [{ header: "Name" }],
      rows: [[{ type: "text", value: over, style: "default", comment: over }]],
    });
    const zip = await ZipArchive.read(bytes);
    const cut = sanitizeSpreadsheetText(
      over,
      SPREADSHEET_EXPORT_LIMITS.cellTextChars,
    );

    expect(cut).toHaveLength(SPREADSHEET_EXPORT_LIMITS.cellTextChars);
    expect(await zip.entry("xl/worksheets/sheet1.xml")?.text()).toContain(
      `>${cut}</t>`,
    );
    expect(await zip.entry("xl/comments1.xml")?.text()).toContain(
      `>${cut}</t>`,
    );
  });

  test("xlsx worksheet name comes from the matter name", async () => {
    const bytes = await buildXlsxExport({
      columns: [
        {
          type: "property",
          id: "p1",
          propertyId: "p1",
          header: "Name",
        },
      ],
      rows: [],
      worksheetName: "Atlas disclosure / privilege review",
    });
    const zip = await ZipArchive.read(bytes);
    const workbook = await zip.entry("xl/workbook.xml")?.text();

    expect(workbook).toContain('name="Atlas disclosure   privilege re"');
  });

  test("xlsx styles headers, widths, freeze pane and flagged cells", async () => {
    const columns = buildExportColumns(tableLayout(), [
      { id: "p1", name: "Risk assessment", tool: manualTool },
    ]);
    const table = buildExportTable(
      columns,
      [
        entity(
          [
            {
              id: "field-1",
              entityId: "entity-1",
              propertyId: "p1",
              content: {
                version: 1,
                type: "text",
                value: "Needs privilege review before disclosure.",
              },
            },
          ],
          {
            cellMetadata: [
              {
                propertyId: "p1",
                metadata: {
                  version: 1,
                  manualFlags: ["needs-review"],
                },
              },
            ],
          },
        ),
      ],
      "en",
      exportOptions(),
    );

    const bytes = await buildXlsxExport(table);
    const zip = await ZipArchive.read(bytes);
    const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();
    const styles = await zip.entry("xl/styles.xml")?.text();

    expect(sheet).toContain('<pane ySplit="1"');
    expect(sheet).toContain('<autoFilter ref="A1:D2"/>');
    expect(sheet).toContain(
      '<col min="1" max="1" width="42" customWidth="1"/>',
    );
    expect(sheet).toContain('<row r="1" ht="22" customHeight="1">');
    expect(sheet).toContain('<c r="A1" s="2" t="inlineStr">');
    expect(sheet).toContain('<c r="A2" s="3" t="inlineStr">');
    expect(styles).toContain('fgColor rgb="FFE5E7EB"');
    expect(styles).toContain(`fgColor rgb="${flagFillColors["needs-review"]}"`);
    expect(styles).toContain('wrapText="1"');
  });

  test("xlsx filters reach the last finding across blank rows and wide reviews", async () => {
    const columns = Array.from({ length: 27 }, (_, index) => ({
      header: `Finding ${String(index + 1)}`,
    }));
    const finding =
      "Notice due within five days.\nConsent required.\nEscalate to counsel.";
    const linked = {
      ...textCell("Lease.docx"),
      hyperlink: "https://app.example.test/document/lease",
    };
    const rows = [
      columns.map(() => textCell("")),
      columns.map((_, index) => (index === 26 ? linked : textCell(finding))),
    ];
    const zip = await ZipArchive.read(await buildXlsxExport({ columns, rows }));
    const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();
    expect(sheet).toContain('<autoFilter ref="A1:AA3"/>');
    expect(sheet).toContain('<row r="3">');
    expect(sheet).toContain(finding);
    expect(sheet).toContain('topLeftCell="A2"');
    expect(sheet).not.toContain("xSplit=");
  });

  test("xlsx pins the document column even when the first row has no file", async () => {
    const columns = [{ header: "Document" }, { header: "Risk" }];
    const rows = [
      [textCell(""), textCell("Pending")],
      [
        {
          ...textCell("Lease.docx"),
          hyperlink: "https://app.example.test/document/lease",
        },
        textCell("High"),
      ],
    ];
    const zip = await ZipArchive.read(await buildXlsxExport({ columns, rows }));
    const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();
    expect(sheet).toContain('topLeftCell="B2"');
    expect(sheet).toContain(
      '<selection pane="bottomRight" activeCell="B2" sqref="B2"/>',
    );
  });

  test("xlsx names the same filter range for readers that use the workbook definition", async () => {
    const zip = await ZipArchive.read(
      await buildXlsxExport({
        worksheetName: "O'Brien & Co/Review",
        columns: [{ header: "Risk" }],
        rows: [[textCell("Low")], [textCell("High")]],
      }),
    );
    const workbook = await zip.entry("xl/workbook.xml")?.text();
    expect(workbook).toContain('name="O&apos;Brien &amp; Co Review"');
    expect(workbook).toContain(
      `<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'O&apos;&apos;Brien &amp; Co Review'!$A$1:$A$3</definedName>`,
    );
    const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();
    expect(sheet).toContain('<autoFilter ref="A1:A3"/>');
    expect(sheet).not.toContain("xSplit=");
  });

  test("xlsx omits both filter references without columns", async () => {
    const zip = await ZipArchive.read(
      await buildXlsxExport({ columns: [], rows: [] }),
    );
    expect(await zip.entry("xl/workbook.xml")?.text()).not.toContain(
      "_FilterDatabase",
    );
    expect(await zip.entry("xl/worksheets/sheet1.xml")?.text()).not.toContain(
      "<autoFilter",
    );
  });

  test("xlsx package contains no macro or external relationship parts", async () => {
    const bytes = await buildXlsxExport({
      columns: [
        {
          type: "property",
          id: "p1",
          propertyId: "p1",
          header: "Link",
        },
      ],
      rows: [
        [textCell('http://example.test =HYPERLINK("http://example.test")')],
      ],
    });
    const zip = await ZipArchive.read(bytes);
    const relFiles = zip.paths().filter((path) => path.endsWith(".rels"));

    expect(zip.paths()).not.toContain("xl/vbaProject.bin");
    expect(zip.paths().some((path) => path.includes("externalLink"))).toBe(
      false,
    );
    for (const relFile of relFiles) {
      const relXml = await zip.entry(relFile)?.text();
      expect(relXml).not.toContain('TargetMode="External"');
      expect(relXml).not.toContain("hyperlink");
    }
  });

  test(
    "xlsx uses the same flag color family as table metadata flags",
    async () => {
      await assertProperty(
        "xlsx uses the same flag color family as table metadata flags",
        fc.asyncProperty(fc.constantFrom(...cellFlagIds), async (flagId) => {
          const columns = buildExportColumns(tableLayout(), [
            { id: "p1", name: "AI status", tool: manualTool },
          ]);
          const table = buildExportTable(
            columns,
            [
              entity(
                [
                  {
                    id: "field-1",
                    entityId: "entity-1",
                    propertyId: "p1",
                    content: {
                      version: 1,
                      type: "text",
                      value: "Flagged value",
                    },
                  },
                ],
                {
                  cellMetadata: [
                    {
                      propertyId: "p1",
                      metadata: {
                        version: 1,
                        manualFlags: [flagId],
                      },
                    },
                  ],
                },
              ),
            ],
            "en",
            exportOptions(),
          );

          const bytes = await buildXlsxExport(table);
          const zip = await ZipArchive.read(bytes);
          const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();
          const styles = await zip.entry("xl/styles.xml")?.text();

          const styleId = /<c r="A2" s="(\d+)"/u.exec(sheet ?? "")?.[1];
          const cellFormats = /<cellXfs.*<\/cellXfs>/su.exec(styles ?? "")?.[0];
          const fillId = [
            ...(cellFormats ?? "").matchAll(/<xf [^>]*fillId="(\d+)"/gu),
          ][Number(styleId)]?.[1];
          const fill = [...(styles ?? "").matchAll(/<fill>.*?<\/fill>/gu)][
            Number(fillId)
          ]?.[0];
          expect(fill).toContain(`fgColor rgb="${flagFillColors[flagId]}"`);
        }),
        { numRuns: cellFlagIds.length },
      );
    },
    propertyTestTimeout(20_000),
  );

  test(
    "xlsx property: arbitrary text remains inline string data",
    async () => {
      await assertProperty(
        "xlsx property: arbitrary text remains inline string data",
        fc.asyncProperty(
          fc.array(fc.string({ maxLength: 80 }), {
            minLength: 1,
            maxLength: 20,
          }),
          async (values) => {
            const bytes = await buildXlsxExport({
              columns: [
                {
                  type: "property",
                  id: "p1",
                  propertyId: "p1",
                  header: "Value",
                },
              ],
              rows: values.map((value) => [
                textCell(sanitizeSpreadsheetCellForTest(value)),
              ]),
            });
            const zip = await ZipArchive.read(bytes);
            const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();
            const workbookRels = await zip
              .entry("xl/_rels/workbook.xml.rels")
              ?.text();
            const rootRels = await zip.entry("_rels/.rels")?.text();

            expect(sheet).not.toContain("<f>");
            expect(sheet).not.toContain("<hyperlink");
            expect(sheet === undefined || hasInvalidXmlTextChar(sheet)).toBe(
              false,
            );
            expect(workbookRels).not.toContain('TargetMode="External"');
            expect(rootRels).not.toContain('TargetMode="External"');
            expect(zip.paths()).not.toContain("xl/vbaProject.bin");
            expect(sheet?.match(/t="inlineStr"/gu)?.length).toBe(
              values.length + 1,
            );
          },
        ),
        { numRuns: 50 },
      );
      // 50 zip builds + parses brush the default 5s timeout on loaded CI
      // runners; the explicit timeout keeps the property run deterministic.
    },
    propertyTestTimeout(20_000),
  );

  test(
    "xlsx property: long arbitrary values are capped before XML output",
    async () => {
      await assertProperty(
        "xlsx property: long arbitrary values are capped before XML output",
        fc.asyncProperty(
          fc
            .integer({ min: 1, max: 200 })
            .map((extraChars) =>
              "x".repeat(SPREADSHEET_EXPORT_LIMITS.cellTextChars + extraChars),
            ),
          async (value) => {
            const bytes = await buildXlsxExport({
              columns: [
                {
                  type: "property",
                  id: "p1",
                  propertyId: "p1",
                  header: "Value",
                },
              ],
              rows: [[textCell(sanitizeSpreadsheetCellForTest(value))]],
            });
            const zip = await ZipArchive.read(bytes);
            const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();

            expect(sheet).toContain("[truncated]");
            expect(sheet).not.toContain(value);
          },
        ),
        { numRuns: 20 },
      );
    },
    propertyTestTimeout(20_000),
  );

  test(
    "xlsx property: generated column widths stay readable and bounded",
    async () => {
      await assertProperty(
        "xlsx property: generated column widths stay readable and bounded",
        fc.asyncProperty(
          fc.array(fc.string({ minLength: 1, maxLength: 40 }), {
            minLength: 1,
            maxLength: 8,
          }),
          fc.array(fc.array(fc.string({ maxLength: 120 }), { maxLength: 8 }), {
            maxLength: 12,
          }),
          async (headers, rowValues) => {
            const columns = headers.map((header, index) => ({
              type: "property" as const,
              id: `p${index}`,
              propertyId: `p${index}`,
              header,
            }));
            const rows = rowValues.map((row) =>
              headers.map((_, index) =>
                textCell(sanitizeSpreadsheetCellForTest(row.at(index) ?? "")),
              ),
            );
            const bytes = await buildXlsxExport({ columns, rows });
            const zip = await ZipArchive.read(bytes);
            const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();
            const widthMatches = [
              ...(sheet?.matchAll(/ width="(?<width>\d+)"/gu) ?? []),
            ];

            expect(widthMatches).toHaveLength(headers.length);
            for (const match of widthMatches) {
              const width = Number(match.groups?.["width"]);
              expect(width).toBeGreaterThanOrEqual(12);
              expect(width).toBeLessThanOrEqual(42);
            }
          },
        ),
        { numRuns: 50 },
      );
      // 50 zip builds + parses can exceed Bun's default 5s timeout on loaded
      // CI runners; keep the invariant broad while making runtime deterministic.
    },
    propertyTestTimeout(20_000),
  );

  test("merges a graded position into one column with its verdict tier and rationale", () => {
    const verdictTool: PropertyTool = {
      version: 1,
      type: "playbook-verdict",
      askPropertyId: "ask",
      rule: { kind: "positionMatch" },
      severity: "high",
      tiers: {
        fallbacks: [],
        acceptableRules: [],
        notAcceptableRules: [],
      },
    };
    const columns = buildExportColumns(tableLayout(), [
      { id: "ask", name: "Payment terms", tool: aiTool },
      { id: "verdict", name: "Payment terms verdict", tool: verdictTool },
    ]);

    // The standalone verdict property never gets its own column.
    expect(
      columns
        .filter((column) => column.type === "property")
        .map((c) => c.header),
    ).toEqual(["Payment terms"]);

    const justifications = new Map<string, JustificationContent>([
      [
        "verdict-field",
        {
          version: 1,
          blocks: [
            {
              kind: "playbook-verdict",
              rationale: "Net 30 exceeds the Net 15 standard.",
            },
          ],
        },
      ],
    ]);
    const table = buildExportTable(
      columns,
      [
        entity([
          {
            id: "ask-field",
            entityId: "entity-1",
            propertyId: "ask",
            content: { version: 1, type: "text", value: "Net 30" },
          },
          {
            id: "verdict-field",
            entityId: "entity-1",
            propertyId: "verdict",
            content: { version: 1, type: "single-select", value: "deviation" },
          },
        ]),
      ],
      "en",
      exportOptions(justifications),
    );

    expect(table.rows[0]?.[0]).toEqual({
      type: "text",
      value: "Net 30 (deviation)",
      style: "default",
      comment: "Net 30 exceeds the Net 15 standard.",
    });
  });

  test("a cited decision passage notes the court's paragraph number in the export's locale", () => {
    const columns = buildExportColumns(tableLayout(), [
      { id: "p1", name: "Holding", tool: aiTool },
    ]);
    const justifications = new Map<string, JustificationContent>([
      [
        "holding-field",
        {
          version: 1,
          blocks: [
            {
              kind: "decision-passage",
              anchorId: "p-8",
              courtParagraphNumber: 1234,
              excerpt: "The appeal is dismissed.",
            },
            {
              kind: "decision-passage",
              anchorId: "p-3",
              courtParagraphNumber: null,
              excerpt: "Facts.",
            },
          ],
        },
      ],
    ]);
    const table = buildExportTable(
      columns,
      [
        entity([
          {
            id: "holding-field",
            entityId: "entity-1",
            propertyId: "p1",
            content: { version: 1, type: "text", value: "Dismissed" },
          },
        ]),
      ],
      "de",
      exportOptions(justifications),
    );

    expect(table.rows[0]?.[0]).toMatchObject({
      comment: "The appeal is dismissed. (\u00b6\u00a01.234)\nFacts.",
    });
  });

  test("links a document cell to its folio deep link and notes the extraction rationale", async () => {
    const columns = buildExportColumns(tableLayout(), [
      { id: "p1", name: "Contract", tool: aiTool },
    ]);
    const justifications = new Map<string, JustificationContent>([
      [
        "file-field",
        {
          version: 1,
          blocks: [
            {
              kind: "docx-folio",
              fileFieldId: toSafeId<"field">("file-field"),
              statements: [
                { text: "Liability is capped at fees paid.", citations: [] },
              ],
            },
          ],
        },
      ],
    ]);
    const table = buildExportTable(
      columns,
      [
        entity([
          {
            id: "file-field",
            entityId: "entity-1",
            propertyId: "p1",
            content: {
              version: 1,
              type: "file",
              id: "11111111-1111-1111-1111-111111111111",
              fileName: "contract.pdf",
              mimeType: "application/pdf",
              sizeBytes: 2048,
              encrypted: false,
              sha256Hex: "a".repeat(64),
              pdfFileId: null,
            },
          },
        ]),
      ],
      "en",
      exportOptions(justifications),
    );

    const bytes = await buildXlsxExport(table);
    const zip = await ZipArchive.read(bytes);
    const sheet = await zip.entry("xl/worksheets/sheet1.xml")?.text();
    const sheetRels = await zip
      .entry("xl/worksheets/_rels/sheet1.xml.rels")
      ?.text();
    const comments = await zip.entry("xl/comments1.xml")?.text();

    expect(sheet).toContain(
      'xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight"',
    );
    expect(sheet).toContain('<hyperlink ref="A2" r:id="rId1"/>');
    expect(sheetRels).toContain('TargetMode="External"');
    expect(sheetRels).toContain(
      "https://app.example.test/workspaces/ws-1/view-1/document?entity=entity-1&amp;field=file-field",
    );
    expect(comments).toContain("Liability is capped at fees paid.");
  });
});
