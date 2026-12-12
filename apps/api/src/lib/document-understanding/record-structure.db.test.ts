import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  documentUnderstandingRecords,
  entities,
  entityVersions,
  fields,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import type { DocumentDescription } from "@/api/lib/document-understanding/description-layer";
import {
  composeDocumentStructure,
  DOCUMENT_STRUCTURE_VERSION,
  fileReading,
  pdfReading,
} from "@/api/lib/document-understanding/layers";
import type { DocumentStructure } from "@/api/lib/document-understanding/layers";
import { readDocumentUnderstandingRecords } from "@/api/lib/document-understanding/read-record";
import {
  type DocumentStructureTarget,
  recordDocumentStructure,
} from "@/api/lib/document-understanding/record-structure";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/** A PDF reading whose pages have the given text layers. */
const pagesReading = (hasText: readonly boolean[]) =>
  pdfReading({
    pageCount: hasText.length,
    pageHasText: (index) => hasText.at(index) === true,
  });

let db: TestDatabase;
const userId = mintAuthProviderId<"user">();
const SHA = "c".repeat(64);
const OTHER_SHA = "d".repeat(64);

type Tenant = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  target: DocumentStructureTarget;
};

const structureOf = (text: string): DocumentStructure =>
  composeDocumentStructure({
    format: PDF_MIME_TYPE,
    maxChars: 10_000,
    reading: pagesReading([true, false]),
    text,
    textIsMarkdown: true,
  });

const ocrStructure: DocumentStructure = {
  ...composeDocumentStructure({
    format: PDF_MIME_TYPE,
    maxChars: 10_000,
    reading: fileReading("ocr"),
    text: "Recognized text",
    textIsMarkdown: false,
  }),
  units: [
    { kind: "page", number: 1, readability: "ocr" },
    { kind: "page", number: 2, readability: "ocr" },
  ],
};

/** One matter holding one PDF whose file field is `sha256Hex`. */
const seedTenant = async (reference: string): Promise<Tenant> => {
  const organizationId = mintAuthProviderId<"organization">();
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const propertyId = createSafeId<"property">();
  const fieldId = createSafeId<"field">();
  const sourceFileId = Bun.randomUUIDv7();
  await db.insert(organization).values({
    id: organizationId,
    name: `Kancelář ${reference}`,
    slug: organizationId,
    createdAt: new Date("2026-11-01T00:00:00Z"),
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: `Spis ${reference}`,
    reference,
  });
  await db.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "Nájemní smlouva.pdf",
  });
  await db.insert(entityVersions).values({
    id: entityVersionId,
    entityId,
    workspaceId,
    versionNumber: 1,
  });
  await db
    .update(entities)
    .set({ currentVersionId: entityVersionId })
    .where(eq(entities.id, entityId));
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    system: true,
    kinds: ["document"],
  });
  await db.insert(fields).values({
    id: fieldId,
    workspaceId,
    entityVersionId,
    propertyId,
    content: {
      type: "file",
      version: 1,
      id: sourceFileId,
      sha256Hex: SHA,
      fileName: "Nájemní smlouva.pdf",
      mimeType: PDF_MIME_TYPE,
      sizeBytes: 2048,
      encrypted: false,
      pdfFileId: null,
    },
  });
  return {
    organizationId,
    workspaceId,
    target: {
      entityId,
      entityVersionId,
      fieldId,
      organizationId,
      sourceFileId,
      sourceSha256Hex: SHA,
      workspaceId,
    },
  };
};

const record = async (
  target: DocumentStructureTarget,
  source: "native" | "ocr" | "none",
  structure: DocumentStructure,
) =>
  await recordDocumentStructure(
    asTestRaw<Parameters<typeof recordDocumentStructure>[0]>(db),
    { source, structure, target },
  );

/** The records a member of `tenant` reads for `target`'s version. */
const readAs = async (tenant: Tenant, target: DocumentStructureTarget) => {
  const safeDb = asTestRaw<SafeDb>(
    createSafeDb(db, [tenant.workspaceId], tenant.organizationId, userId),
  );
  return (
    await safeDb(
      async (tx) =>
        await readDocumentUnderstandingRecords({
          tx,
          entityVersionId: target.entityVersionId,
          workspaceId: target.workspaceId,
        }),
    )
  ).unwrap();
};

let first: Tenant;
let second: Tenant;

beforeAll(async () => {
  db = await getTestDb();
  await db.insert(user).values({
    id: userId,
    name: "Tereza Málková",
    email: `${userId}@example.test`,
  });
  first = await seedTenant("NS-2026-114");
  second = await seedTenant("NS-2026-115");
});

afterAll(async () => {
  await deleteOrganizationsForTest(db, [
    first.organizationId,
    second.organizationId,
  ]);
  await db.delete(user).where(inArray(user.id, [userId]));
  await releaseTestDb();
});

describe("the structure layer of a document understanding record", () => {
  test("is stored once per file and read back after a replay", async () => {
    const structure = structureOf("# Nájemní smlouva\n\n## Nájemné");
    expect(await record(first.target, "native", structure)).toBe(true);
    expect(await record(first.target, "native", structure)).toBe(true);

    const [stored, ...rest] = await readAs(first, first.target);
    expect(rest).toEqual([]);
    expect(stored?.fieldId).toBe(first.target.fieldId);
    expect(stored?.structure).toMatchObject({
      state: "ready",
      version: DOCUMENT_STRUCTURE_VERSION,
      source: "native",
      content: structure,
    });
    expect(stored?.description).toEqual({ state: "missing" });
    expect(stored?.facts).toEqual({ state: "missing" });

    // Headings are document content: the row holds them encrypted only.
    const [raw] = await db
      .select({ ciphertext: documentUnderstandingRecords.structureCiphertext })
      .from(documentUnderstandingRecords)
      .where(eq(documentUnderstandingRecords.fieldId, first.target.fieldId));
    const storedBytes = raw?.ciphertext ?? Buffer.alloc(0);
    expect(storedBytes.length).toBeGreaterThan(0);
    expect(storedBytes.includes(Buffer.from("Nájemné"))).toBe(false);
    expect(storedBytes.includes(Buffer.from('"units"'))).toBe(false);
  });

  test("keeps an OCR reading over a later native reading of the same bytes", async () => {
    await record(first.target, "ocr", ocrStructure);
    await record(first.target, "native", structureOf("no text"));

    const [stored] = await readAs(first, first.target);
    expect(stored?.structure).toMatchObject({
      source: "ocr",
      content: ocrStructure,
    });
  });

  test("keeps a reading over a later unprocessed record of the same bytes", async () => {
    await record(first.target, "none", {
      ...structureOf(""),
      units: [{ kind: "file", readability: "unsupported" }],
    });

    const [stored] = await readAs(first, first.target);
    expect(stored?.structure).toMatchObject({
      source: "ocr",
      content: ocrStructure,
    });
  });

  test("is refused for bytes the field does not hold in that version", async () => {
    expect(
      await record(
        { ...first.target, sourceSha256Hex: OTHER_SHA },
        "native",
        structureOf("# Superseded"),
      ),
    ).toBe(false);
    expect(
      await record(
        { ...first.target, entityVersionId: createSafeId<"entityVersion">() },
        "native",
        structureOf("# Other version"),
      ),
    ).toBe(false);

    const [stored, ...rest] = await readAs(first, first.target);
    expect(rest).toEqual([]);
    expect(stored?.sourceSha256Hex).toBe(SHA);
    expect(stored?.structure).toMatchObject({ source: "ocr" });
  });

  test("clears later layers when the file's bytes change", async () => {
    const sealed = await encryptContent(
      first.organizationId,
      JSON.stringify({
        summary: "A lease.",
        sections: [],
        documentType: null,
        input: {
          textChars: 8,
          readChars: 8,
          textTruncated: false,
          headingsOmitted: 0,
          documentTypes: "listed",
        },
        execution: null,
      } satisfies DocumentDescription),
    );
    await db
      .update(documentUnderstandingRecords)
      .set({
        descriptionCiphertext: sealed.ciphertext,
        descriptionIv: sealed.iv,
        descriptionBuiltAt: new Date("2026-11-30T12:00:00Z"),
        descriptionVersion: 1,
      })
      .where(
        and(
          eq(documentUnderstandingRecords.workspaceId, first.workspaceId),
          eq(documentUnderstandingRecords.fieldId, first.target.fieldId),
        ),
      );
    // Same bytes: the described layer stays.
    await record(first.target, "ocr", ocrStructure);
    expect((await readAs(first, first.target))[0]?.description).toMatchObject({
      state: "ready",
      content: { summary: "A lease." },
    });

    // The field holds new bytes (a row written in place, as a repair would).
    const [field] = await db
      .select({ content: fields.content })
      .from(fields)
      .where(eq(fields.id, first.target.fieldId));
    await db
      .update(fields)
      .set({
        content:
          field?.content.type === "file"
            ? { ...field.content, sha256Hex: OTHER_SHA }
            : field?.content,
      })
      .where(eq(fields.id, first.target.fieldId));
    const changed = { ...first.target, sourceSha256Hex: OTHER_SHA };
    expect(await record(changed, "native", structureOf("# Dodatek"))).toBe(
      true,
    );
    const [stored] = await readAs(first, first.target);
    expect(stored?.sourceSha256Hex).toBe(OTHER_SHA);
    expect(stored?.structure).toMatchObject({ source: "native" });
    expect(stored?.description).toEqual({ state: "missing" });
  });

  test("is never read across organizations, even for identical bytes", async () => {
    await record(second.target, "none", {
      ...structureOf(""),
      units: [{ kind: "file", readability: "encrypted" }],
    });

    expect(await readAs(second, first.target)).toEqual([]);
    expect(await readAs(first, second.target)).toEqual([]);
    const [own] = await readAs(second, second.target);
    expect(own?.structure).toMatchObject({
      source: "none",
      content: { units: [{ kind: "file", readability: "encrypted" }] },
    });
    // One row per organization: identical bytes are never shared.
    const rows = await db
      .select({ organizationId: documentUnderstandingRecords.organizationId })
      .from(documentUnderstandingRecords)
      .where(
        inArray(documentUnderstandingRecords.organizationId, [
          first.organizationId,
          second.organizationId,
        ]),
      );
    expect(rows.map((row) => row.organizationId).toSorted()).toEqual(
      [first.organizationId, second.organizationId].toSorted(),
    );
  });

  test("goes with the entity version it describes", async () => {
    await db.delete(entities).where(eq(entities.id, second.target.entityId));
    expect(
      await db
        .select({ id: documentUnderstandingRecords.id })
        .from(documentUnderstandingRecords)
        .where(
          eq(
            documentUnderstandingRecords.organizationId,
            second.organizationId,
          ),
        ),
    ).toEqual([]);
  });
});
