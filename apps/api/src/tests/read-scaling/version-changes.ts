import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { entities, entityVersions, fields } from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import versionChangeSection from "@/api/handlers/entities/versions/changes/get";
import versionChangeSearch from "@/api/handlers/entities/versions/changes/search";
import versionDiff from "@/api/handlers/entities/versions/diff";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  queryCountLogger,
  runWithMeasuredQueryCounter,
} from "@/api/lib/db-query-counter";
import { createFileKey } from "@/api/lib/files/utils";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { seedFileProperty } from "@/api/tests/read-scaling/hidden-text";
import {
  type TestDatabase,
  withQueryLogger,
} from "@/api/tests/security/test-utils";

type Matter = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

export const docxOf = async (...paragraphs: string[]) =>
  await minimalDocx(
    paragraphs
      .map(
        (text) =>
          `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`,
      )
      .join(""),
  );

/** One file of a version: its property, and its bytes where they are kept. */
type SeedFile = {
  propertyId: SafeId<"property">;
  bytes?: Uint8Array;
  mimeType?: string;
};

type SeedDocumentOptions = Matter & {
  storage: FakeS3;
  /** The files of each version, the oldest version first. */
  versions: readonly (readonly SeedFile[])[];
};

/** A document with its versions; the last one is the current one. */
export const seedVersionedDocument = async (
  db: TestDatabase,
  { organizationId, storage, versions, workspaceId }: SeedDocumentOptions,
) => {
  const entityId = createSafeId<"entity">();
  const seeded = versions.map((files, index) => ({
    versionId: createSafeId<"entityVersion">(),
    versionNumber: index + 1,
    files: files.map((file) => ({ ...file, fieldId: createSafeId<"field">() })),
  }));
  await db.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "Contract.docx",
  });
  await db.insert(entityVersions).values(
    seeded.map(({ versionId, versionNumber }) => ({
      id: versionId,
      entityId,
      workspaceId,
      versionNumber,
    })),
  );
  const fieldRows = seeded.flatMap(({ files, versionId }) =>
    files.map(({ bytes, fieldId, mimeType = DOCX_MIME_TYPE, propertyId }) => {
      const fileId = createSafeId<"userFile">();
      if (bytes !== undefined) {
        storage.put(
          envBase.S3_BUCKET,
          createFileKey({ organizationId, workspaceId, fileId, mimeType }),
          bytes,
        );
      }
      return {
        id: fieldId,
        workspaceId,
        propertyId,
        entityVersionId: versionId,
        content: {
          version: 1 as const,
          type: "file" as const,
          id: fileId,
          fileName: "Contract.docx",
          mimeType,
          sizeBytes: 1000,
          encrypted: false,
          sha256Hex: "a".repeat(64),
          pdfFileId: null,
        },
      };
    }),
  );
  await db.insert(fields).values(fieldRows);
  await db
    .update(entities)
    .set({ currentVersionId: seeded.at(-1)?.versionId ?? null })
    .where(eq(entities.id, entityId));
  return {
    entityId,
    versions: seeded.map(({ files, versionId }) => ({
      versionId,
      fieldIds: files.map(({ fieldId }) => fieldId),
    })),
  };
};

type VersionChangesFixture = Matter & {
  database: TestDatabase;
  entityId: SafeId<"entity">;
  fieldId: SafeId<"field">;
  previousVersionId: SafeId<"entityVersion">;
  userId: SafeId<"user">;
  versionId: SafeId<"entityVersion">;
};

/** A document with `size` older versions, among `size` others of its matter. */
export const seedVersionChangesScaling = async (
  database: TestDatabase,
  {
    size,
    storage,
    userId,
    ...matter
  }: Matter & { size: number; storage: FakeS3; userId: SafeId<"user"> },
): Promise<VersionChangesFixture> => {
  const propertyId = await seedFileProperty(database, matter);
  const target = await seedVersionedDocument(database, {
    ...matter,
    storage,
    versions: [
      ...Array.from({ length: size }, () => [{ propertyId }]),
      [
        {
          propertyId,
          bytes: await docxOf("1. Cena", "Cena je 5.", "2. Doba", "Rok."),
        },
      ],
      [
        {
          propertyId,
          bytes: await docxOf("1. Cena", "Cena je 7.", "2. Doba", "Rok."),
        },
      ],
    ],
  });
  for (let index = 0; index < size; index += 1) {
    await seedVersionedDocument(database, {
      ...matter,
      storage,
      versions: [[{ propertyId }]],
    });
  }
  const current =
    target.versions.at(-1) ?? panic("A seeded document has a version");
  const previous =
    target.versions.at(-2) ?? panic("A seeded document has two versions");
  return {
    ...matter,
    previousVersionId: previous.versionId,
    database: withQueryLogger(database, queryCountLogger),
    entityId: target.entityId,
    fieldId: current.fieldIds.at(0) ?? panic("A seeded version has a file"),
    userId,
    versionId: current.versionId,
  };
};

const contextOf = ({
  database,
  entityId,
  organizationId,
  userId,
  versionId,
  workspaceId,
}: VersionChangesFixture) => ({
  safeDb: createSafeDb(
    markRlsDatabase(database),
    [workspaceId],
    organizationId,
    userId,
  ),
  scopedDb: NO_DB,
  audit: NO_AUDIT,
  workspaceId,
  session: { activeOrganizationId: organizationId },
  user: { id: userId },
  request: new Request("https://example.test/"),
  params: { workspaceId, entityId, versionId },
});

const queryOf = ({ fieldId, previousVersionId }: VersionChangesFixture) => ({
  fieldId,
  previousVersionId,
});

const measured = async (
  read: () => Promise<{ rows: number; answer: unknown }>,
) =>
  await runWithMeasuredQueryCounter(async (counter) => {
    const { answer, rows } = await read();
    return {
      statements: counter.count,
      transactionRoundTrips: counter.transactions,
      responseBytes: Buffer.byteLength(JSON.stringify(answer)),
      rows,
    };
  });

const versionDiffScalingScenario = {
  name: "what a document version changed",
  definition: versionDiff,
  measure: async (fixture: VersionChangesFixture) =>
    await measured(async () => {
      const answer = await versionDiff.handler(
        createTestHandlerContext<Parameters<typeof versionDiff.handler>[0]>({
          ...contextOf(fixture),
          query: queryOf(fixture),
        }),
      );
      return "changes" in answer
        ? { answer, rows: answer.changes.sections.length }
        : panic("Version diff scaling requires an answer");
    }),
};

const versionChangeSectionScalingScenario = {
  name: "one changed section of a document version",
  definition: versionChangeSection,
  measure: async (fixture: VersionChangesFixture) =>
    await measured(async () => {
      const context = contextOf(fixture);
      const answer = await versionChangeSection.handler(
        createTestHandlerContext<
          Parameters<typeof versionChangeSection.handler>[0]
        >({
          ...context,
          params: { ...context.params, section: 1 },
          query: queryOf(fixture),
        }),
      );
      return "paragraphs" in answer
        ? { answer, rows: answer.paragraphs.length }
        : panic("Changed section scaling requires an answer");
    }),
};

const versionChangeSearchScalingScenario = {
  name: "search in what a document version changed",
  definition: versionChangeSearch,
  measure: async (fixture: VersionChangesFixture) =>
    await measured(async () => {
      const answer = await versionChangeSearch.handler(
        createTestHandlerContext<
          Parameters<typeof versionChangeSearch.handler>[0]
        >({
          ...contextOf(fixture),
          query: { ...queryOf(fixture), query: "cena" },
        }),
      );
      return "sections" in answer
        ? { answer, rows: answer.sections.length }
        : panic("Change search scaling requires an answer");
    }),
};

export const versionChangesScalingScenarios = [
  versionDiffScalingScenario,
  versionChangeSectionScalingScenario,
  versionChangeSearchScalingScenario,
];
