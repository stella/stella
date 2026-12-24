import { describe, expect, test } from "bun:test";

import type { FieldContent } from "@/api/db/schema-validators";
import { toSafeId } from "@/api/lib/branded-types";
import { DATA_SOURCE_TOOLS } from "@/api/lib/data-sources/registry";
import type { McpMode } from "@/api/mcp/constants";
import { DOCUMENT_TOOL_SET } from "@/api/mcp/document-tools";
import { finalizeToolEgress } from "@/api/mcp/egress";
import { serializeToolResult } from "@/api/mcp/tool-utils";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

// The real anonymizer runs here: what it does not recognize by itself is
// exactly what these cases are about.

const WORKSPACE_ID = "22222222-2222-4222-8222-222222222222";
const DOCUMENT_ID = "00000000-0000-4000-8000-0000000e0001";
const VERSION_ID = "00000000-0000-4000-8000-000000030001";

const emptyCatalogs = async ({
  workspaceIds,
}: {
  workspaceIds: readonly string[];
}) => new Map(workspaceIds.map((id) => [id, []]));

/** The text `read_document` answers with for a version holding `content`. */
const readCell = async (
  content: FieldContent,
  mode: McpMode = "anonymized",
): Promise<string> => {
  const { safeDb, scopedDb } = createScopedDbMock(
    {
      query: {
        entities: {
          findFirst: async () => ({
            workspaceId: WORKSPACE_ID,
            kind: "document",
            name: "Notes",
          }),
        },
        entityVersions: {
          findFirst: async () => ({
            id: VERSION_ID,
            versionNumber: 1,
            stamp: null,
            label: null,
            description: null,
            createdAt: new Date("2026-01-01"),
            fields: [
              {
                id: "field_1",
                propertyId: "prop_1",
                content: structuredClone(content),
              },
            ],
          }),
        },
      },
    },
    { authorizedWorkspaceIds: [WORKSPACE_ID] },
  );
  const context = authorizedMcpContextForTest({
    accessibleWorkspaceIds: [toSafeId<"workspace">(WORKSPACE_ID)],
    accessibleWorkspaceIdSet: new Set([WORKSPACE_ID]),
    accessibleWorkspaceStatusById: new Map([[WORKSPACE_ID, "active"]]),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole: "owner",
    organizationId: toSafeId<"organization">(
      "11111111-1111-4111-8111-111111111111",
    ),
    recordAuditEvent: asTestRaw(async () => undefined),
    safeDb,
    scopedDb,
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });
  const response = await mcpToolHandler(
    DOCUMENT_TOOL_SET,
    "read_document",
  )({
    args: { document_id: DOCUMENT_ID, version_id: VERSION_ID },
    context,
  });
  return JSON.stringify(
    serializeToolResult(
      await finalizeToolEgress(
        { context, mode, outputSchema: undefined, response },
        {
          loadAnonymizationAllowlistCanonicalsByWorkspace: emptyCatalogs,
          loadAnonymizationGazetteerEntriesByWorkspace: emptyCatalogs,
        },
      ),
    ),
  );
};

const record = (
  values: Extract<
    Extract<
      Extract<FieldContent, { type: "record" }>["state"],
      { status: "resolved" }
    >["result"],
    { kind: "one" }
  >["record"],
): FieldContent => ({
  version: 1,
  type: "record",
  schemaVersion: 1,
  state: {
    status: "resolved",
    input: values,
    provenance: {
      url: "https://register.example/entry/petra-dvorakova?id=27082440",
      retrievedAt: "2026-01-01T00:00:00.000Z",
      sha256: "0".repeat(64),
    },
    result: { kind: "one", record: values },
  },
});

const file = (
  parts: Partial<Extract<FieldContent, { type: "file" }>>,
): FieldContent => ({
  version: 1,
  type: "file",
  id: "00000000-0000-4000-8000-0000000f0001",
  fileName: "notes.docx",
  mimeType: "text/plain",
  sizeBytes: 1,
  encrypted: false,
  sha256Hex: "0".repeat(64),
  pdfFileId: null,
  ...parts,
});

/** Every cell text that shows one value by itself, holding `value`. */
const cellsShowing = (value: string): FieldContent[] => [
  { version: 1, type: "text", value },
  { version: 1, type: "single-select", value },
  { version: 1, type: "multi-select", value: ["a", value] },
  { version: 1, type: "date", value },
  { version: 1, type: "person", userId: null, name: value, image: null },
  {
    version: 1,
    type: "clip",
    url: "https://news.example/a",
    citation: value,
  },
  record({ value }),
  {
    version: 1,
    type: "record",
    schemaVersion: 1,
    state: {
      status: "input-needs-review",
      input: {},
      issues: [{ key: "query", code: "invalid", message: value }],
    },
  },
  file({ scanWarnings: [value] }),
];

/** Those cells and a file that is named so. */
const cellsNaming = (value: string): FieldContent[] => [
  ...cellsShowing(value),
  file({ fileName: `${value}.pdf` }),
];

const LONE_VALUES = [
  ["a register number", "27082440"],
  ["a grouped register number", "270 82 440"],
  ["a tax number", "CZ27082440"],
  ["a personal number", "800101/1234"],
  ["a number with a prefix", "SC123456"],
  ["a file number", "KSPH 60 INS 1234/2024"],
  ["a number among a few words", "AB, ref 27082440, Brno, Czech Republic"],
  ["a number with spaces around it", `${" ".repeat(40)}27082440  `],
  ["a number written like a placeholder", "[REF_27082440]"],
  ["a name", "Petra Dvořáková"],
] as const;

const ADDRESSES = [
  "https://register.example/entry/petra-dvorakova?id=27082440",
  "www.register.example/entry/petra-dvorakova?id=27082440",
  "Entry: https://register.example/entry/petra-dvorakova?id=27082440 and more.",
  "HTTPS://register.example/entry/petra-dvorakova#27082440",
] as const;

describe("read_document in anonymized mode", () => {
  test.each(LONE_VALUES)("withholds %s in every cell", async (_kind, value) => {
    for (const cell of cellsNaming(value)) {
      expect(await readCell(cell)).not.toContain(value.trim());
      expect(await readCell(cell, "default")).toContain(value);
    }
  });

  test.each([
    "petraDvorakova",
    "buyerPetraDvorakova",
    "petraDvořáková",
    "ico27082440",
  ])("reads the key %s of a record like its values", async (key) => {
    const cell = record({ status: "approved", [key]: "granted" });
    const answer = await readCell(cell);
    expect(answer).not.toContain(key);
    expect(answer).not.toMatch(/petra|dvor|dvoř|27082440/iu);
    // A new name costs neither the value nor the keys beside it.
    const stored = await readCell(cell, "default");
    expect(stored).toContain(key);
    for (const kept of [/granted/gu, /status\\*":\\*"approved/gu]) {
      expect(answer.match(kept)).toEqual(stored.match(kept));
    }
  });

  test("keeps two keys apart whose names are withheld alike", async () => {
    const answer = await readCell(
      record({ ico27082440: "granted", dic27082440: "refused" }),
    );
    expect(answer).not.toContain("27082440");
    expect(answer).toContain("granted");
    expect(answer).toContain("refused");
  });

  test("an issue names its field as the record beside it does", async () => {
    const answer = await readCell({
      version: 1,
      type: "record",
      schemaVersion: 1,
      state: {
        status: "input-needs-review",
        input: { petraDvorakova: null },
        issues: [{ key: "petraDvorakova", code: "missing", message: "Empty" }],
      },
    });
    expect(answer).not.toContain("petraDvorakova");
    expect(answer).toMatch(/"input\\*":\{\\*"\[PERSON_1\]/u);
    expect(answer).toMatch(/"key\\*":\\*"\[PERSON_1\]/u);
  });

  test("keeps the field names of stella's own data sources", async () => {
    const keys = DATA_SOURCE_TOOLS.flatMap(({ input, output }) =>
      [...input.fields, ...output.schema.fields].map(({ key }) => key),
    );
    const answer = await readCell(
      record(Object.fromEntries(keys.map((key) => [key, true]))),
    );
    for (const key of new Set(keys)) {
      expect(answer).toContain(`${key}\\":true`);
    }
  });

  test("withholds a register number stored as a number in a record", async () => {
    const answer = await readCell(record({ value: 27_082_440, open: true }));
    expect(answer).not.toContain("27082440");
    expect(answer).toContain("true");
  });

  test("keeps what a cell says and names what the anonymizer recognizes", async () => {
    for (const cell of cellsNaming("approved")) {
      expect(await readCell(cell)).toContain("approved");
    }
    for (const cell of cellsShowing("12. 3. 2024")) {
      expect(await readCell(cell)).toContain("[DATE_1]");
    }
  });

  test("a date cell reads like the same date in a text cell", async () => {
    for (const value of ["1980-01-01", "2024-02-29"]) {
      const [date, text] = await Promise.all([
        readCell({ version: 1, type: "date", value }),
        readCell({ version: 1, type: "text", value }),
      ]);
      expect(date).not.toContain(value);
      expect(
        date.replaceAll(/"date\\*"/gu, (type) => type.replace("date", "text")),
      ).toBe(text);
    }
  });

  test.each(ADDRESSES)("keeps only the origin of %s", async (address) => {
    for (const cell of cellsNaming(address)) {
      const answer = await readCell(cell);
      expect(answer).toContain("register.example");
      expect(answer).not.toContain("petra-dvorakova");
      expect(answer).not.toContain("27082440");
    }
  });

  test("keeps of a record's source its origin, times and nothing else", async () => {
    const stamped = (sourceDataAsOf: string): FieldContent => ({
      version: 1,
      type: "record",
      schemaVersion: 1,
      state: {
        status: "not-found",
        input: {},
        provenance: {
          url: "https://register.example/entry",
          retrievedAt: "2026-01-01T00:00:00.000Z",
          sha256: "0".repeat(64),
          sourceDataAsOf,
        },
      },
    });
    for (const stamp of ["2026-01-15", "2026-01-15T09:26:35.000Z"]) {
      const answer = await readCell(stamped(stamp));
      expect(answer).toContain(stamp);
      expect(answer).toContain("2026-01-01T00:00:00.000Z");
      expect(answer).not.toContain("0".repeat(64));
    }
    const worded = "2026-01-15 (Petra Dvořáková)";
    expect(await readCell(stamped(worded))).not.toContain("Petra");
    expect(await readCell(stamped(worded), "default")).toContain(worded);
  });

  test("keeps only the origin of an address", async () => {
    const answer = await readCell(
      record({ link: "https://register.example/entry/petra-dvorakova" }),
    );
    expect(answer).toContain("https://register.example");
    expect(answer).not.toContain("petra-dvorakova");
    expect(answer).not.toContain("27082440");

    const clip = await readCell({
      version: 1,
      type: "clip",
      url: "https://news.example/petra-dvorakova?file=27082440",
    });
    expect(clip).toContain("https://news.example");
    expect(clip).not.toContain("petra-dvorakova");
    expect(clip).not.toContain("27082440");
  });

  test("leaves out a person's picture", async () => {
    const person = {
      version: 1,
      type: "person",
      userId: null,
      name: "Petra Dvořáková",
      image: "https://img.example/4f1c",
    } as const satisfies FieldContent;
    expect(await readCell(person)).not.toContain("img.example");
    expect(await readCell(person, "default")).toContain("img.example");
  });
});

describe("read_document in every mode", () => {
  const previewed = file({
    pdfDerivative: { status: "ready" },
    thumbnailFileId: "00000000-0000-4000-8000-0000000f0002",
    placeholder: "data:image/png;base64,AAAA",
    thumbnailDerivative: { status: "ready" },
  });

  test.each(["anonymized", "default"] as const)(
    "a file cell carries no preview or conversion state (%s)",
    async (mode) => {
      const answer = await readCell(previewed, mode);
      expect(answer).toContain("sizeBytes");
      for (const key of [
        "pdfDerivative",
        "placeholder",
        "thumbnailDerivative",
        "thumbnailFileId",
      ]) {
        expect(answer).not.toContain(key);
      }
    },
  );
});
