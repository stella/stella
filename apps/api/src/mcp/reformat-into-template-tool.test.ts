import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import { toSafeId } from "@/api/lib/branded-types";
import type { ShownVersion } from "@/api/lib/entity-versions/shown-version";
import type { StoreFileDeliveryOptions } from "@/api/lib/file-delivery/store";
import type { scanFile } from "@/api/lib/file-scan/scan";
import { folioTemplatePlanEngine } from "@/api/lib/templates/house-style/folio-engine";
import {
  handleReformatIntoTemplateDownloadTool,
  handleReformatIntoTemplateTool,
} from "@/api/mcp/reformat-into-template-tool";
import type { ReformatIntoTemplateDependencies } from "@/api/mcp/reformat-into-template-tool";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import {
  reformatSourceFixture,
  reformatTemplateFixture,
} from "@/api/tests/helpers/reformat-docx-fixtures";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock, withSavepoints } from "@/api/tests/scoped-db-mock";

const ORGANIZATION_ID = toSafeId<"organization">("org_1");
const WORKSPACE_ID = toSafeId<"workspace">(
  "00000000-0000-4000-8000-000000000001",
);
const ENTITY_ID = "00000000-0000-4000-8000-000000000002";
const VERSION_ID = toSafeId<"entityVersion">(
  "00000000-0000-4000-8000-000000000003",
);
const TEMPLATE_ID = toSafeId<"template">(
  "00000000-0000-4000-8000-000000000004",
);
const harness = async ({
  tracked = false,
  matterStatus = "active",
  accessible = true,
  candidates = [
    {
      id: TEMPLATE_ID,
      name: "Agreement",
      tags: ["house-style"],
      whenToUse: "Service agreements",
      whenNotToUse: null,
    },
  ],
}: {
  tracked?: boolean;
  matterStatus?: "active" | "archived";
  accessible?: boolean;
  candidates?: Awaited<
    ReturnType<ReformatIntoTemplateDependencies["listHouseStyleTemplates"]>
  >;
} = {}) => {
  const deliveries: StoreFileDeliveryOptions[] = [];
  const { safeDb, scopedDb } = createScopedDbMock(
    withSavepoints({
      // A download records its template's use in one statement.
      execute: async () => await Promise.resolve([]),
      query: {
        entities: {
          findFirst: async () =>
            await Promise.resolve({
              workspaceId: WORKSPACE_ID,
              kind: "document",
              name: "Services agreement",
            }),
        },
      },
    }),
  );
  const context = asTestRaw<AuthorizedMcpRequestContext>({
    accessibleWorkspaceIds: accessible ? [WORKSPACE_ID] : [],
    accessibleWorkspaceIdSet: new Set<string>(accessible ? [WORKSPACE_ID] : []),
    accessibleWorkspaceStatusById: new Map([[WORKSPACE_ID, matterStatus]]),
    accessibleWorkspaces: [],
    grantedScopes: ["stella:read", "stella:templates"],
    credentialPermissions: { template: ["use"], workspace: ["read"] },
    memberRole: "owner",
    organizationId: ORGANIZATION_ID,
    recordAuditEvent: async () => {
      await Promise.resolve();
    },
    safeDb,
    scopedDb,
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });
  const sourceBytes = await reformatSourceFixture({ tracked });
  const templateBytes = await reformatTemplateFixture();
  const dependencies: ReformatIntoTemplateDependencies = {
    engine: folioTemplatePlanEngine,
    loadSourceDocument: async () =>
      await Promise.resolve({
        status: "ok" as const,
        source: {
          entityId: toSafeId<"entity">(ENTITY_ID),
          workspaceId: WORKSPACE_ID,
          parentId: null,
          versionId: VERSION_ID,
          fileName: "Services agreement.docx",
          bytes: sourceBytes,
        },
      }),
    listHouseStyleTemplates: async () => await Promise.resolve(candidates),
    loadStoredTemplateSource: async () =>
      await Promise.resolve(
        Result.ok({
          name: "Agreement",
          fileName: "agreement.docx",
          templateId: TEMPLATE_ID,
          file: asTestRaw({ bytes: templateBytes.slice().buffer }),
        }),
      ),
    scanFile: asTestRaw<typeof scanFile>(
      async () =>
        await Promise.resolve(Result.ok({ verdict: "accept", findings: [] })),
    ),
    createEntityFromBuffer: async (input) =>
      Result.ok({
        entityId: toSafeId<"entity">("00000000-0000-4000-8000-000000000008"),
        entityVersionId: toSafeId<"entityVersion">(
          "00000000-0000-4000-8000-000000000009",
        ),
        fieldId: toSafeId<"field">("00000000-0000-4000-8000-000000000010"),
        fileName: input.fileName,
        renamed: false,
      }),
    storeFileDelivery: async (input) => {
      deliveries.push(input);
      return Result.ok({
        delivery: {
          fileName: input.fileName,
          contentType: input.contentType,
          sizeBytes: input.bytes.byteLength,
          sha256: sha256Hex(input.bytes),
          downloadUrl: "https://stella.example.test/delivery",
          expiresAt: "2026-12-02T13:00:00Z",
        },
        uploadId: toSafeId<"fileComparisonUpload">(
          "00000000-0000-4000-8000-000000000005",
        ),
      });
    },
  };
  return { context, deliveries, dependencies };
};

describe("reformat_into_template", () => {
  test("legacy callers still receive IDs for the document saved beside the source", async () => {
    const { context, deliveries, dependencies } = await harness();
    const result = await handleReformatIntoTemplateTool(
      {
        args: { document_id: ENTITY_ID },
        context: {
          ...context,
          credentialPermissions: {
            template: ["use"],
            workspace: ["read"],
            entity: ["create"],
          },
        },
      },
      dependencies,
    );
    expect(result).toMatchObject({
      status: "success",
      data: {
        documentId: "00000000-0000-4000-8000-000000000008",
        versionId: "00000000-0000-4000-8000-000000000009",
        fileName: "Services agreement (Agreement).docx",
      },
    });
    expect(deliveries).toEqual([]);
  });

  test("does not stage a download for a document outside the caller's matters", async () => {
    const { context, deliveries, dependencies } = await harness({
      accessible: false,
    });
    const result = await handleReformatIntoTemplateDownloadTool(
      { args: { document_id: ENTITY_ID }, context },
      dependencies,
    );

    expect(result).toMatchObject({ status: "error" });
    expect(deliveries).toEqual([]);
  });

  describe("with an earlier version on screen", () => {
    const shownVersion = {
      type: "earlier",
      entityId: toSafeId<"entity">(ENTITY_ID),
      workspaceId: WORKSPACE_ID,
      fieldId: toSafeId<"field">("00000000-0000-4000-8000-000000000011"),
      versionId: toSafeId<"entityVersion">(
        "00000000-0000-4000-8000-000000000012",
      ),
      versionNumber: 1,
      fileName: "Services agreement.docx",
      mimeType: DOCX_MIME_TYPE,
    } as const satisfies ShownVersion;

    test.each([
      { asked: "no version", named: {}, reads: shownVersion.versionId },
      {
        asked: "a version by name",
        named: { version_id: VERSION_ID },
        reads: VERSION_ID,
      },
    ])("$asked reformats the right one", async ({ named, reads }) => {
      const { context, dependencies } = await harness();
      const read: (string | undefined)[] = [];
      const result = await handleReformatIntoTemplateDownloadTool(
        {
          args: { document_id: ENTITY_ID, ...named },
          context: { ...context, shownVersion },
        },
        {
          ...dependencies,
          loadSourceDocument: async (options) => {
            read.push(options.versionId);
            return await dependencies.loadSourceDocument(options);
          },
        },
      );

      expect(result).toMatchObject({ status: "success" });
      expect(read).toEqual([reads]);
    });

    test("a version that is gone is not replaced by the current one", async () => {
      const { context, deliveries, dependencies } = await harness();
      const result = await handleReformatIntoTemplateDownloadTool(
        {
          args: { document_id: ENTITY_ID },
          context: { ...context, shownVersion },
        },
        {
          ...dependencies,
          loadSourceDocument: async () =>
            await Promise.resolve({ status: "version_not_found" }),
        },
      );

      expect(JSON.stringify(result)).toContain("on screen no longer exists");
      expect(deliveries).toEqual([]);
    });
  });

  test("delivers a DOCX with the house style and its formatting note", async () => {
    const { context, deliveries, dependencies } = await harness({
      matterStatus: "archived",
    });
    const result = await handleReformatIntoTemplateDownloadTool(
      { args: { document_id: ENTITY_ID }, context },
      dependencies,
    );

    if ("egress" in result || result.status !== "success") {
      throw new Error(JSON.stringify(result));
    }
    expect(result.data).toMatchObject({
      download: {
        fileName: "Services agreement (Agreement).docx",
        contentType: DOCX_MIME_TYPE,
        downloadUrl: "https://stella.example.test/delivery",
      },
      template: {
        templateId: TEMPLATE_ID,
        name: "Agreement",
        selection: "automatic",
      },
      note: {
        numbering: "keep_source",
        counts: { paragraphsPlaced: 6, labelsWrittenAsText: 0 },
        itemsOmitted: 0,
      },
    });

    // The use it records is asserted against a real database in
    // reformat-into-template-tool.integration.test.ts.
    expect(deliveries).toHaveLength(1);
    const [delivered] = deliveries;
    expect(delivered).toMatchObject({
      kind: "delivery",
      organizationId: ORGANIZATION_ID,
      sourceWorkspaceId: WORKSPACE_ID,
      userId: context.userId,
    });
    const output = (
      await folioTemplatePlanEngine.analyze(
        delivered?.bytes ?? new Uint8Array(),
      )
    ).unwrap();
    const shown = output.blocks.map(({ label, text }) =>
      label === null ? text : `${label} ${text}`,
    );
    expect(shown).toContain("1.1. The supplier provides the services.");
    expect(shown).toContain("1.2. The customer pays the fee.");
  });

  test("refuses a document with tracked changes by name without staging a download", async () => {
    const { context, deliveries, dependencies } = await harness({
      tracked: true,
    });
    const result = await handleReformatIntoTemplateDownloadTool(
      { args: { document_id: ENTITY_ID, template_id: TEMPLATE_ID }, context },
      dependencies,
    );

    expect(result).toMatchObject({
      status: "error",
      error: {
        type: "structured",
        code: "validation_error",
        issues: [expect.objectContaining({ code: "tracked_changes" })],
      },
    });
    expect(deliveries).toEqual([]);
  });

  test("the refusal of a document with tracked changes names the three choices", async () => {
    const { context, dependencies } = await harness({ tracked: true });
    const result = await handleReformatIntoTemplateDownloadTool(
      { args: { document_id: ENTITY_ID, template_id: TEMPLATE_ID }, context },
      dependencies,
    );

    if ("egress" in result || result.status !== "error") {
      throw new Error(JSON.stringify(result));
    }
    const refusal = JSON.stringify(result.error);
    for (const choice of ["keep", "accept", "reject"]) {
      expect(refusal).toContain(choice);
    }
    expect(refusal).toContain("tracked_changes");
  });

  test("reformats the text with the tracked changes accepted or rejected when the caller says which", async () => {
    for (const [choice, sentence] of [
      ["accept", "1.2. The customer pays the agreed fee."],
      // The fixture's insertion is all the source adds to "pays fee".
      ["reject", "1.2. The customer pays fee."],
    ] as const) {
      const { context, deliveries, dependencies } = await harness({
        tracked: true,
      });
      const result = await handleReformatIntoTemplateDownloadTool(
        {
          args: {
            document_id: ENTITY_ID,
            template_id: TEMPLATE_ID,
            tracked_changes: choice,
          },
          context,
        },
        dependencies,
      );

      if ("egress" in result || result.status !== "success") {
        throw new Error(JSON.stringify(result));
      }
      // The note says which text the output is and how many changes that
      // settled.
      expect(result.data).toMatchObject({
        note: {
          items: expect.arrayContaining([
            { kind: "tracked_changes_resolved", reason: choice, count: 1 },
          ]),
        },
      });
      const [delivered] = deliveries;
      const output = (
        await folioTemplatePlanEngine.analyze(
          delivered?.bytes ?? new Uint8Array(),
        )
      ).unwrap();
      // One text, with no change left in it.
      expect(output.trackedChanges).toBe(0);
      expect(
        output.blocks.map(({ label, text }) =>
          label === null ? text : `${label} ${text}`,
        ),
      ).toContain(sentence);
    }
  });

  test("asks for the template when several fit the document equally", async () => {
    const { context, deliveries, dependencies } = await harness({
      // Only the file extension would match the first.
      candidates: ["DOCX Letter", "Memo"].map((name, index) => ({
        id: toSafeId<"template">(
          `00000000-0000-4000-8000-00000000001${String(index)}`,
        ),
        name,
        tags: ["house-style"],
        whenToUse: null,
        whenNotToUse: null,
      })),
    });
    const result = await handleReformatIntoTemplateDownloadTool(
      { args: { document_id: ENTITY_ID }, context },
      dependencies,
    );

    expect(result).toMatchObject({
      status: "error",
      error: { code: "validation_error" },
    });
    expect(deliveries).toEqual([]);
  });
});
