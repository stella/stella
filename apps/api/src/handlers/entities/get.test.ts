import { Result } from "better-result";
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { readEntityByIdHandler } from "@/api/handlers/entities/get";
import { toSafeId } from "@/api/lib/branded-types";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const findFirstMock = mock();
const processingRunFindFirstMock = mock();

describe("readEntityByIdHandler", () => {
  beforeEach(() => {
    findFirstMock.mockReset();
    processingRunFindFirstMock.mockReset();
    processingRunFindFirstMock.mockResolvedValue(null);
    findFirstMock.mockResolvedValue({
      kind: "document",
      name: "Share Purchase Agreement",
      extractedContent: null,
      currentVersion: {
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        id: "entity_version_1",
        stamp: null,
        emailFilingRefusal: { sourceFileId: "file_1", reason: "no_sender" },
        fields: [
          {
            id: "field_1",
            propertyId: "property_1",
            content: { type: "file", id: "file_1" },
          },
        ],
      },
      versions: [{ id: "entity_version_1" }],
    });
  });

  test("loads extraction provenance with the bounded current fields", async () => {
    const { safeDb } = createScopedDbMock({
      query: {
        documentProcessingRuns: { findFirst: processingRunFindFirstMock },
        entities: { findFirst: findFirstMock },
      },
    });

    const result = await Result.gen(() =>
      readEntityByIdHandler({
        safeDb,
        workspaceId: toSafeId("ws_1"),
        entityId: toSafeId("entity_1"),
      }),
    );

    expect(Result.isOk(result)).toBe(true);
    expect(result.isOk() && result.value.emailFilingRefusal).toEqual({
      fieldId: toSafeId<"field">("field_1"),
      reason: "no_sender",
    });
    expect(findFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({
        with: expect.objectContaining({
          extractedContent: {
            with: {
              citations: {
                columns: {
                  entityVersionId: true,
                  ordinal: true,
                  kind: true,
                  rawText: true,
                  start: true,
                  end: true,
                  page: true,
                  jurisdiction: true,
                  eli: true,
                  anchor: true,
                  resolution: true,
                  decisionId: true,
                  legislationDocumentId: true,
                },
                where: { ordinal: { gt: -1 } },
                limit: 101,
                orderBy: { ordinal: "asc" },
              },
            },
            extras: { extractedAtToken: expect.any(Function) },
            columns: {
              extractedAt: true,
              citationsOutcome: true,
              sourceEntityVersionId: true,
              sourceFieldId: true,
              sourceFileId: true,
              sourceSha256Hex: true,
            },
          },
          currentVersion: expect.objectContaining({
            with: expect.objectContaining({
              fields: expect.objectContaining({
                orderBy: { id: "asc" },
              }),
            }),
          }),
          versions: {
            columns: { id: true },
            limit: 1,
            orderBy: { id: "desc", versionNumber: "desc" },
          },
        }),
      }),
    );
  });

  test("returns the persisted field used as the entity extraction source", async () => {
    findFirstMock.mockResolvedValue({
      kind: "document",
      name: "Share Purchase Agreement",
      extractedContent: {
        extractedAt: new Date("2026-01-03T00:00:00.000Z"),
        citationsOutcome: "indexed",
        sourceEntityVersionId: "entity_version_1",
        citations: [
          {
            entityVersionId: "entity_version_1",
            ordinal: 0,
            kind: "decision",
            rawText: "ECLI:EU:C:2020:559",
            start: 0,
            end: 18,
            page: 1,
            jurisdiction: "EU",
            eli: null,
            anchor: null,
            resolution: "unresolved",
            decisionId: null,
            legislationDocumentId: null,
          },
          {
            entityVersionId: "withdrawn",
            ordinal: 1,
            kind: "decision",
            rawText: "old",
            start: 20,
            end: 23,
            page: 1,
            jurisdiction: "EU",
            eli: null,
            anchor: null,
            resolution: "unresolved",
            decisionId: null,
            legislationDocumentId: null,
          },
        ],
        sourceFieldId: "field_sibling",
        sourceFileId: "file_sibling",
        sourceSha256Hex: "b".repeat(64),
      },
      currentVersion: {
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        id: "entity_version_1",
        stamp: null,
        fields: [
          {
            id: "field_text",
            propertyId: "property_text",
            content: { type: "text", value: "Reference" },
          },
          {
            id: "field_email",
            propertyId: "property_email",
            content: {
              type: "file",
              id: "file_email",
              sha256Hex: "a".repeat(64),
            },
          },
          {
            id: "field_sibling",
            propertyId: "property_sibling",
            content: {
              type: "file",
              id: "file_sibling",
              sha256Hex: "b".repeat(64),
            },
          },
        ],
      },
      versions: [{ id: "entity_version_1" }],
    });
    const { safeDb } = createScopedDbMock({
      query: {
        documentProcessingRuns: { findFirst: processingRunFindFirstMock },
        entities: { findFirst: findFirstMock },
      },
    });

    const result = await Result.gen(() =>
      readEntityByIdHandler({
        safeDb,
        workspaceId: toSafeId("ws_1"),
        entityId: toSafeId("entity_1"),
      }),
    );

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.citations).toMatchObject([
        { ordinal: 0, rawText: "ECLI:EU:C:2020:559", resolution: "unresolved" },
      ]);
      expect(result.value.citationsStatus).toBe("indexed");
      expect(result.value.hasMoreCitations).toBe(false);
      expect(result.value.extractionFileFieldId).toBe(
        toSafeId<"field">("field_sibling"),
      );
      expect(result.value.processingFileFieldId).toBe(
        toSafeId<"field">("field_sibling"),
      );
    }
  });

  test("keeps stale extraction unavailable while returning one live processing file", async () => {
    findFirstMock.mockResolvedValue({
      kind: "document",
      name: "Replacement Agreement",
      extractedContent: {
        citations: [],
        extractedAt: new Date("2026-01-01T00:00:00.000Z"),
        sourceEntityVersionId: "entity_version_old",
        sourceFieldId: "field_old",
        sourceFileId: "file_old",
        sourceSha256Hex: "a".repeat(64),
      },
      currentVersion: {
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        id: "entity_version_1",
        stamp: null,
        fields: [
          {
            id: "field_current",
            propertyId: "property_current",
            content: {
              type: "file",
              id: "file_current",
              sha256Hex: "b".repeat(64),
            },
          },
        ],
      },
      versions: [{ id: "entity_version_1" }],
    });
    const { safeDb } = createScopedDbMock({
      query: {
        documentProcessingRuns: { findFirst: processingRunFindFirstMock },
        entities: { findFirst: findFirstMock },
      },
    });

    const result = await Result.gen(() =>
      readEntityByIdHandler({
        safeDb,
        workspaceId: toSafeId("ws_1"),
        entityId: toSafeId("entity_1"),
      }),
    );

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.extractionFileFieldId).toBeNull();
      expect(result.value.processingFileFieldId).toBe(
        toSafeId<"field">("field_current"),
      );
    }
  });

  test("does not advertise stale legacy extraction after file replacement", async () => {
    findFirstMock.mockResolvedValue({
      kind: "document",
      name: "Replacement Email",
      extractedContent: {
        citations: [],
        extractedAt: new Date("2026-01-01T00:00:00.000Z"),
        sourceEntityVersionId: null,
        sourceFieldId: null,
        sourceFileId: null,
        sourceSha256Hex: null,
      },
      currentVersion: {
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        id: "entity_version_2",
        stamp: null,
        fields: [
          {
            id: "field_replacement",
            propertyId: "property_current",
            content: {
              type: "file",
              id: "file_replacement",
              sha256Hex: "b".repeat(64),
            },
          },
        ],
      },
      versions: [{ id: "entity_version_2" }],
    });
    const { safeDb } = createScopedDbMock({
      query: {
        documentProcessingRuns: { findFirst: processingRunFindFirstMock },
        entities: { findFirst: findFirstMock },
      },
    });

    const result = await Result.gen(() =>
      readEntityByIdHandler({
        safeDb,
        workspaceId: toSafeId("ws_1"),
        entityId: toSafeId("entity_1"),
      }),
    );

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.extractionFileFieldId).toBeNull();
      expect(result.value.processingFileFieldId).toBe(
        toSafeId<"field">("field_replacement"),
      );
    }
  });

  test("returns the designated source while extraction is pending and ignores JSON-null fields", async () => {
    findFirstMock.mockResolvedValue({
      kind: "document",
      name: "Pending Email",
      extractedContent: null,
      currentVersion: {
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        id: "entity_version_1",
        stamp: null,
        fields: [
          {
            id: "field_null",
            propertyId: "property_null",
            content: null,
          },
          {
            id: "field_email",
            propertyId: "property_email",
            content: {
              type: "file",
              id: "file_email",
              sha256Hex: "a".repeat(64),
            },
          },
        ],
      },
      versions: [{ id: "entity_version_1" }],
    });
    const { safeDb } = createScopedDbMock({
      query: {
        documentProcessingRuns: { findFirst: processingRunFindFirstMock },
        entities: { findFirst: findFirstMock },
      },
    });

    const result = await Result.gen(() =>
      readEntityByIdHandler({
        safeDb,
        workspaceId: toSafeId("ws_1"),
        entityId: toSafeId("entity_1"),
      }),
    );

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.extractionFileFieldId).toBe(
        toSafeId<"field">("field_email"),
      );
      expect(result.value.processingFileFieldId).toBe(
        toSafeId<"field">("field_email"),
      );
    }
  });

  test("returns the queued source selected by an explicit file property on a new version", async () => {
    findFirstMock.mockResolvedValue({
      kind: "document",
      name: "Pending Agreement",
      extractedContent: null,
      currentVersion: {
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        id: "entity_version_2",
        stamp: null,
        fields: [
          {
            id: "field_default",
            propertyId: "property_default",
            content: {
              type: "file",
              id: "file_default",
              sha256Hex: "a".repeat(64),
            },
          },
          {
            id: "field_explicit",
            propertyId: "property_explicit",
            content: {
              type: "file",
              id: "file_explicit",
              sha256Hex: "b".repeat(64),
            },
          },
        ],
      },
      versions: [{ id: "entity_version_2" }],
    });
    processingRunFindFirstMock.mockResolvedValue({ fieldId: "field_explicit" });
    const { safeDb } = createScopedDbMock({
      query: {
        documentProcessingRuns: { findFirst: processingRunFindFirstMock },
        entities: { findFirst: findFirstMock },
      },
    });

    const result = await Result.gen(() =>
      readEntityByIdHandler({
        safeDb,
        workspaceId: toSafeId("ws_1"),
        entityId: toSafeId("entity_1"),
      }),
    );

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.extractionFileFieldId).toBe(
        toSafeId<"field">("field_explicit"),
      );
    }
    expect(processingRunFindFirstMock).toHaveBeenCalledWith({
      where: {
        entityId: { eq: "entity_1" },
        entityVersionId: { eq: "entity_version_2" },
        kind: { eq: "native-extraction" },
        status: { in: ["queued", "running", "failed"] },
        workspaceId: { eq: "ws_1" },
      },
      columns: { fieldId: true },
      orderBy: { createdAt: "desc", id: "desc" },
    });
  });
});
