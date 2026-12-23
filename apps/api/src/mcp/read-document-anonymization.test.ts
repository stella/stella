import { describe, expect, test } from "bun:test";

import type { FieldContent } from "@/api/db/schema-validators";
import { toSafeId } from "@/api/lib/branded-types";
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

describe("read_document in anonymized mode", () => {
  test.each([
    ["a register number as text", "27082440"],
    ["a register number as a number", 27_082_440],
    ["a grouped register number", "270 82 440"],
    ["a tax number", "CZ27082440"],
    ["a personal number", "800101/1234"],
    ["a number with a prefix", "SC123456"],
    ["a file number", "KSPH 60 INS 1234/2024"],
    ["a name", "Petra Dvořáková"],
  ])("withholds %s in a record", async (_kind, value) => {
    const answer = await readCell(record({ value, status: "active" }));
    expect(answer).not.toContain(String(value));
    expect(answer).toContain("active");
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
  const file = {
    version: 1,
    type: "file",
    id: "00000000-0000-4000-8000-0000000f0001",
    fileName: "notes.docx",
    mimeType: "text/plain",
    sizeBytes: 1,
    encrypted: false,
    sha256Hex: "0".repeat(64),
    pdfFileId: null,
    pdfDerivative: { status: "ready" },
    thumbnailFileId: "00000000-0000-4000-8000-0000000f0002",
    placeholder: "data:image/png;base64,AAAA",
    thumbnailDerivative: { status: "ready" },
  } as const satisfies FieldContent;

  test.each(["anonymized", "default"] as const)(
    "a file cell carries no preview or conversion state (%s)",
    async (mode) => {
      const answer = await readCell(file, mode);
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
