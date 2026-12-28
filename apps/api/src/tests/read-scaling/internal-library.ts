import { panic, Result } from "better-result";
import { inArray, sql } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  legalReaderAnnotations,
  libraryCitationOccurrences,
  libraryCollections,
  libraryEditions,
  libraryRevisions,
  librarySections,
  libraryWorks,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import listLibraryDecisionBacklinks from "@/api/handlers/library/backlinks/decisions/list";
import listLibraryProvisionBacklinks from "@/api/handlers/library/backlinks/provisions/list";
import listLibraryCollections from "@/api/handlers/library/collections/list";
import getLibraryCounts from "@/api/handlers/library/counts/get";
import listLibrarySectionAnnotations from "@/api/handlers/library/editions/annotations/list";
import getLibraryEdition from "@/api/handlers/library/editions/get";
import searchLibraryEdition from "@/api/handlers/library/editions/search";
import listLibrarySectionCitations from "@/api/handlers/library/editions/sections/citations/list";
import getLibrarySection from "@/api/handlers/library/editions/sections/get";
import getLibraryWork from "@/api/handlers/library/get";
import inspectLibraryImport from "@/api/handlers/library/imports/previews/create";
import inspectLibraryImportUploads from "@/api/handlers/library/imports/uploads/previews/create";
import listLibraryWorks from "@/api/handlers/library/list";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { libraryImportUploadKey } from "@/api/lib/library/source-upload";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const SAMPLE_PDF_BYTES = [
  "%PDF-1.4",
  "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
  "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
  "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
  "4 0 obj << /Length 44 >> stream",
  "BT /F1 12 Tf 20 100 Td (Commentary.) Tj ET",
  "endstream endobj",
  "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
  "trailer << /Root 1 0 R >>",
  "%%EOF",
].join("\n");

const SAMPLE_DECISION_ID = "00000000-0000-4000-8000-000000000777";
const SAMPLE_ELI = "eli/cz/sb/2012/89";
const SAMPLE_ANCHOR = "par_1729";
const SAMPLE_SECTION_TEXT =
  "Komentář k předsmluvní odpovědnosti podle § 1729 odst. 1 občanského zákoníku.";

const sampleSection = (anchorId: string) => ({
  sectionIndex: 0,
  slug: "par-1729",
  title: "§ 1729 Předsmluvní odpovědnost",
  headingLevel: 1,
  plainText: SAMPLE_SECTION_TEXT,
  searchVector: sql`to_tsvector('simple', ${SAMPLE_SECTION_TEXT})`,
  blocks: [
    {
      id: anchorId,
      anchorId,
      type: "paragraph" as const,
      plainText: SAMPLE_SECTION_TEXT,
      inlines: [
        {
          type: "text" as const,
          text: SAMPLE_SECTION_TEXT,
        },
      ],
    },
  ],
  notes: [],
});

export const seedInternalLibraryScaling = async (
  db: GatedTestDb,
  size: number,
) => {
  const orgIds = Array.from({ length: size }, () =>
    mintAuthProviderId<"organization">(),
  );
  const userId = mintAuthProviderId<"user">();
  const targetOrgId = orgIds.at(0) ?? panic("Library scaling needs an org");

  await db.insert(organization).values(
    orgIds.map((id) => ({
      id,
      name: `Library scaling ${id}`,
      slug: `lib-scaling-${id}`,
      createdAt: new Date(),
    })),
  );
  await db.insert(user).values({
    id: userId,
    name: "Library scaling actor",
    email: `${userId}@example.test`,
  });
  await db.insert(member).values(
    orgIds.map((organizationId) => ({
      id: Bun.randomUUIDv7(),
      organizationId,
      userId,
      role: "owner",
      createdAt: new Date(),
    })),
  );

  const workIds = orgIds.map(() => createSafeId<"libraryWork">());
  const editionIds = orgIds.map(() => createSafeId<"libraryEdition">());
  const revisionIds = orgIds.map(() => createSafeId<"libraryRevision">());
  const sectionIds = orgIds.map(() => createSafeId<"librarySection">());

  await db.insert(libraryWorks).values(
    orgIds.map((organizationId, index) => ({
      id: workIds[index] ?? panic("workId"),
      organizationId,
      title: `Občanský zákoník: Komentář ${String(index)}`,
      workKind: "commentary" as const,
      authors: ["Jiří Švestka"],
      jurisdiction: "CZ",
      language: "cs",
      primaryActEli: SAMPLE_ELI,
      createdBy: userId,
      updatedBy: userId,
    })),
  );

  await db.insert(libraryEditions).values(
    orgIds.map((organizationId, index) => ({
      id: editionIds[index] ?? panic("editionId"),
      organizationId,
      workId: workIds[index] ?? panic("workId"),
      editionLabel: "2. vydání (2024)",
      publicationYear: 2024,
      sourceObjectKey: `${organizationId}/library/sample.docx`,
      sourceFilename: "sample.docx",
      sourceMime:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sourceSha256Hex: "a".repeat(64),
      sourceByteSize: 1024,
      createdBy: userId,
      updatedBy: userId,
    })),
  );

  await db.insert(libraryRevisions).values(
    orgIds.map((organizationId, index) => ({
      id: revisionIds[index] ?? panic("revisionId"),
      organizationId,
      editionId: editionIds[index] ?? panic("editionId"),
      revisionNumber: 2,
      processorVersion: 1,
      extractorVersion: 1,
      parseStatus: "ready" as const,
      citationStatus: "ready" as const,
      toc: [
        {
          sectionId: sectionIds[index] ?? panic("sectionId"),
          slug: "par-1729",
          title: "§ 1729 Předsmluvní odpovědnost",
          headingLevel: 1 as const,
          sectionIndex: 0,
          children: [],
        },
      ],
    })),
  );

  await db.execute(sql`
    UPDATE library_editions e
    SET active_revision_id = r.id
    FROM library_revisions r
    WHERE r.edition_id = e.id
      AND e.organization_id IN (${sql.join(
        orgIds.map((id) => sql`${id}`),
        sql`, `,
      )})
  `);

  await db.insert(librarySections).values(
    orgIds.map((organizationId, index) => ({
      id: sectionIds[index] ?? panic("sectionId"),
      organizationId,
      editionId: editionIds[index] ?? panic("editionId"),
      revisionId: revisionIds[index] ?? panic("revisionId"),
      ...sampleSection("b-1"),
    })),
  );

  await db.insert(libraryCitationOccurrences).values([
    ...orgIds.map((organizationId, index) => ({
      id: createSafeId<"libraryCitationOccurrence">(),
      organizationId,
      editionId: editionIds[index] ?? panic("editionId"),
      revisionId: revisionIds[index] ?? panic("revisionId"),
      sectionId: sectionIds[index] ?? panic("sectionId"),
      blockAnchorId: "b-1",
      startOffset: 0,
      endOffset: 6,
      rawText: "§ 1729",
      relation: "cites" as const,
      evidence: "prose" as const,
      resolutionStatus: "resolved" as const,
      targetKind: "statute_provision" as const,
      targetJurisdiction: "CZ",
      targetEli: SAMPLE_ELI,
      targetProvisionAnchor: SAMPLE_ANCHOR,
    })),
    ...orgIds.map((organizationId, index) => ({
      id: createSafeId<"libraryCitationOccurrence">(),
      organizationId,
      editionId: editionIds[index] ?? panic("editionId"),
      revisionId: revisionIds[index] ?? panic("revisionId"),
      sectionId: sectionIds[index] ?? panic("sectionId"),
      blockAnchorId: "b-1",
      startOffset: 0,
      endOffset: 6,
      rawText: "25 Cdo 1234/2020",
      relation: "cites" as const,
      evidence: "prose" as const,
      resolutionStatus: "resolved" as const,
      targetKind: "case_law_decision" as const,
      targetJurisdiction: "CZ",
      targetDecisionId: SAMPLE_DECISION_ID,
      targetReferenceLabel: "25 Cdo 1234/2020",
    })),
  ]);

  await db.insert(libraryCollections).values(
    orgIds.map((organizationId, index) => ({
      id: createSafeId<"libraryCollection">(),
      organizationId,
      name: `Civil Law ${String(index)}`,
      createdBy: userId,
    })),
  );

  const safeDb = createSafeDb(markRlsDatabase(db), [], targetOrgId, userId);

  const targetEditionId = editionIds[0] ?? panic("target editionId");
  const previousRevisionId = createSafeId<"libraryRevision">();
  const previousSectionId = createSafeId<"librarySection">();
  const targetSectionId = sectionIds[0] ?? panic("target sectionId");

  // Exercise the historical projection, including its single section read,
  // at both tenant sizes. Publication has already advanced the edition.
  await db.insert(libraryRevisions).values({
    id: previousRevisionId,
    organizationId: targetOrgId,
    editionId: targetEditionId,
    revisionNumber: 1,
    parseStatus: "ready",
  });
  await db.insert(librarySections).values({
    id: previousSectionId,
    organizationId: targetOrgId,
    editionId: targetEditionId,
    revisionId: previousRevisionId,
    ...sampleSection("b-4"),
  });
  const historicalAnnotation = {
    id: createSafeId<"legalReaderAnnotation">(),
    organizationId: targetOrgId,
    userId,
    targetType: "library-edition" as const,
    targetId: targetEditionId,
    libraryRevisionId: previousRevisionId,
    librarySectionId: previousSectionId,
    kind: "highlight" as const,
    visibility: "shared" as const,
    color: "yellow" as const,
    style: "highlight" as const,
    blockAnchorId: "b-4",
    startOffset: 0,
    endOffset: 8,
    quote: "Komentář",
    quotePrefix: "",
    quoteSuffix: " k předsmluvní",
  };
  const seededAnnotation = await safeDb(async (tx) => {
    await tx.insert(legalReaderAnnotations).values(historicalAnnotation);
  });
  if (Result.isError(seededAnnotation)) {
    return panic(
      `Failed to seed library scaling annotation: ${seededAnnotation.error.message}`,
    );
  }

  return {
    organizationId: targetOrgId,
    userId,
    workId: workIds[0] ?? panic("target workId"),
    editionId: targetEditionId,
    sectionId: targetSectionId,
    revisionId: revisionIds.at(0) ?? panic("target revisionId"),
    historicalAnnotation,
    safeDb,
    cleanup: async () => {
      await db
        .delete(libraryWorks)
        .where(inArray(libraryWorks.organizationId, orgIds));
      await deleteOrganizationsForTest(db, orgIds);
      await db.delete(user).where(inArray(user.id, [userId]));
    },
  };
};

type LibraryScalingFixture = Awaited<
  ReturnType<typeof seedInternalLibraryScaling>
>;

const measureResponse = async <T>(
  run: () => Promise<T | HttpStatusResponse>,
  rowsOf: (response: T) => number,
) =>
  await runWithMeasuredQueryCounter(async (counter) => {
    const response = await run();
    if (response instanceof HttpStatusResponse) {
      return panic("Library scaling handler returned an HTTP error response");
    }
    return {
      statements: counter.count,
      transactionRoundTrips: counter.transactions,
      responseBytes: Buffer.byteLength(JSON.stringify(response)),
      rows: rowsOf(response),
    };
  });

const baseContext = (fixture: LibraryScalingFixture, route: string) => ({
  request: new Request(`https://example.test${route}`),
  route,
  user: { id: fixture.userId },
  session: { activeOrganizationId: fixture.organizationId },
  memberRole: sessionMemberRole("owner"),
  safeDb: fixture.safeDb,
});

export const internalLibraryScalingScenarios = [
  {
    name: "library collections list",
    definition: listLibraryCollections,
    measure: async (fixture: LibraryScalingFixture) =>
      await measureResponse(
        async () =>
          await listLibraryCollections.handler(
            asTestRaw<Parameters<typeof listLibraryCollections.handler>[0]>({
              ...baseContext(fixture, "/v1/library/collections"),
            }),
          ),
        (res) => res.items.length,
      ),
  },
  {
    name: "library works list",
    definition: listLibraryWorks,
    measure: async (fixture: LibraryScalingFixture) =>
      await measureResponse(
        async () =>
          await listLibraryWorks.handler(
            asTestRaw<Parameters<typeof listLibraryWorks.handler>[0]>({
              ...baseContext(fixture, "/v1/library/works"),
              query: {},
            }),
          ),
        (res) => res.items.length,
      ),
  },
  {
    name: "library counts",
    definition: getLibraryCounts,
    measure: async (fixture: LibraryScalingFixture) =>
      await measureResponse(
        async () =>
          await getLibraryCounts.handler(
            asTestRaw<Parameters<typeof getLibraryCounts.handler>[0]>({
              ...baseContext(fixture, "/v1/library/counts"),
            }),
          ),
        (res) => res.all,
      ),
  },
  {
    name: "library work get",
    definition: getLibraryWork,
    measure: async (fixture: LibraryScalingFixture) =>
      await measureResponse(
        async () =>
          await getLibraryWork.handler(
            asTestRaw<Parameters<typeof getLibraryWork.handler>[0]>({
              ...baseContext(fixture, "/v1/library/works/:workId"),
              params: { workId: fixture.workId },
            }),
          ),
        () => 1,
      ),
  },
  {
    name: "library edition get",
    definition: getLibraryEdition,
    measure: async (fixture: LibraryScalingFixture) =>
      await measureResponse(
        async () =>
          await getLibraryEdition.handler(
            asTestRaw<Parameters<typeof getLibraryEdition.handler>[0]>({
              ...baseContext(fixture, "/v1/library/editions/:editionId"),
              params: { editionId: fixture.editionId },
            }),
          ),
        () => 1,
      ),
  },
  {
    name: "library edition search",
    definition: searchLibraryEdition,
    measure: async (fixture: LibraryScalingFixture) =>
      await measureResponse(
        async () =>
          await searchLibraryEdition.handler(
            asTestRaw<Parameters<typeof searchLibraryEdition.handler>[0]>({
              ...baseContext(fixture, "/v1/library/editions/:editionId/search"),
              params: { editionId: fixture.editionId },
              query: { query: "předsmluvní" },
            }),
          ),
        (res) => res.items.length,
      ),
  },
  {
    name: "library section get",
    definition: getLibrarySection,
    measure: async (fixture: LibraryScalingFixture) =>
      await measureResponse(
        async () =>
          await getLibrarySection.handler(
            asTestRaw<Parameters<typeof getLibrarySection.handler>[0]>({
              ...baseContext(
                fixture,
                "/v1/library/editions/:editionId/sections/:sectionId",
              ),
              params: {
                editionId: fixture.editionId,
                sectionId: fixture.sectionId,
              },
            }),
          ),
        () => 1,
      ),
  },
  {
    name: "library section annotations list",
    definition: listLibrarySectionAnnotations,
    measure: async (fixture: LibraryScalingFixture) =>
      await measureResponse(
        async () =>
          await listLibrarySectionAnnotations.handler(
            asTestRaw<
              Parameters<typeof listLibrarySectionAnnotations.handler>[0]
            >({
              ...baseContext(
                fixture,
                "/v1/library/editions/:editionId/sections/:sectionId/annotations",
              ),
              params: {
                editionId: fixture.editionId,
                sectionId: fixture.sectionId,
              },
              query: {},
            }),
          ),
        (res) => res.items.length,
      ),
  },
  {
    name: "library section citations list",
    definition: listLibrarySectionCitations,
    measure: async (fixture: LibraryScalingFixture) =>
      await measureResponse(
        async () =>
          await listLibrarySectionCitations.handler(
            asTestRaw<
              Parameters<typeof listLibrarySectionCitations.handler>[0]
            >({
              ...baseContext(
                fixture,
                "/v1/library/editions/:editionId/sections/:sectionId/citations",
              ),
              params: {
                editionId: fixture.editionId,
                sectionId: fixture.sectionId,
              },
            }),
          ),
        (res) => res.occurrences.length,
      ),
  },
  {
    name: "library provision backlinks list",
    definition: listLibraryProvisionBacklinks,
    measure: async (fixture: LibraryScalingFixture) =>
      await measureResponse(
        async () =>
          await listLibraryProvisionBacklinks.handler(
            asTestRaw<
              Parameters<typeof listLibraryProvisionBacklinks.handler>[0]
            >({
              ...baseContext(fixture, "/v1/library/backlinks/provisions"),
              query: {
                jurisdiction: "CZ",
                eli: SAMPLE_ELI,
                anchor: SAMPLE_ANCHOR,
              },
            }),
          ),
        (res) => res.items.length,
      ),
  },
  {
    name: "library decision backlinks list",
    definition: listLibraryDecisionBacklinks,
    measure: async (fixture: LibraryScalingFixture) =>
      await measureResponse(
        async () =>
          await listLibraryDecisionBacklinks.handler(
            asTestRaw<
              Parameters<typeof listLibraryDecisionBacklinks.handler>[0]
            >({
              ...baseContext(
                fixture,
                "/v1/library/backlinks/decisions/:decisionId",
              ),
              params: { decisionId: SAMPLE_DECISION_ID },
              query: {},
            }),
          ),
        (res) => res.items.length,
      ),
  },
  {
    name: "library import preview inspect",
    definition: inspectLibraryImport,
    measure: async (fixture: LibraryScalingFixture) =>
      await measureResponse(
        async () =>
          await inspectLibraryImport.handler(
            asTestRaw<Parameters<typeof inspectLibraryImport.handler>[0]>({
              ...baseContext(fixture, "/v1/library/imports/preview"),
              body: {
                files: new File([SAMPLE_PDF_BYTES], "commentary-ch1.pdf", {
                  type: "application/pdf",
                }),
              },
            }),
          ),
        (res) => res.plan.groups.length,
      ),
  },
  {
    name: "library import upload preview inspect",
    definition: inspectLibraryImportUploads,
    measure: async (fixture: LibraryScalingFixture) => {
      const { envBase } = await import("@/api/env-base");
      const storage = startFakeS3();
      const uploadId = createSafeId<"libraryImportUpload">();
      storage.put(
        envBase.S3_BUCKET,
        libraryImportUploadKey({
          organizationId: fixture.organizationId,
          uploadId,
        }),
        Buffer.from(SAMPLE_PDF_BYTES, "utf-8"),
        PDF_MIME_TYPE,
      );
      try {
        return await measureResponse(
          async () =>
            await inspectLibraryImportUploads.handler(
              asTestRaw<
                Parameters<typeof inspectLibraryImportUploads.handler>[0]
              >({
                ...baseContext(fixture, "/v1/library/imports/uploads/previews"),
                body: {
                  uploads: [
                    {
                      uploadId,
                      fileName: "commentary-ch1.pdf",
                      mimeType: PDF_MIME_TYPE,
                    },
                  ],
                },
              }),
            ),
          (res) => res.plan.groups.length,
        );
      } finally {
        storage.stop();
      }
    },
  },
] as const;
