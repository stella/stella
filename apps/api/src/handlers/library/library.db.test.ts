import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { LIBRARY_UNSUPPORTED_FORMAT_CODE } from "@stll/api-contract/library";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { ReaderTextQuoteSelector } from "@stll/legal-ast/reader-text-quote";

import {
  legalReaderAnnotations,
  libraryCitationOccurrences,
  libraryEditions,
  libraryEditorialCoverages,
  libraryIngestionJobs,
  libraryRevisions,
  librarySections,
  libraryWorks,
  organizationSettings,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  provisionAnchorLineage,
  provisionAnchorSubtreeSql,
} from "@/api/lib/case-law/provision-anchor-lineage";
import { createReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/create";
import { deleteReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/delete";
import { listLibrarySectionAnnotationsHandler } from "@/api/lib/legal-search/reader-annotations/list";
import { updateReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/update";
import { assembleMultiPartLibraryRevision } from "@/api/lib/library/assemble-revision";
import { libraryProcessingMode } from "@/api/lib/library/process-revision";
import {
  findLibraryBacklinksForDecision,
  findLibraryBacklinksForProvision,
} from "@/api/lib/library/reverse-lookup";
import { validateLibrarySourceFormat } from "@/api/lib/library/source-upload";
import { isLocalDocumentOcrConfigured } from "@/api/lib/ocr-local/recognize-local";
import { mixedPdfBook } from "@/api/tests/helpers/mixed-pdf-book";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
const createdWorkIds: SafeId<"libraryWork">[] = [];

const scopedDbA = () =>
  createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
const scopedDbB = () =>
  createScopedDb(testDb, [ids.wsB1], ids.orgB, ids.userB1);

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

// Every book here cites the same provisions, so one left behind is a hit in
// the next test, whichever that is.
afterEach(async () => {
  await testDb
    .delete(libraryWorks)
    .where(inArray(libraryWorks.id, createdWorkIds.splice(0)));
});

afterAll(async () => {
  await releaseRlsFixture();
});

const sectionContent = (firstAnchor: number) => {
  const paragraphs = ["Commentary on § 1729 and § 1729 odst. 1.", "§ 1729"];
  return {
    blocks: paragraphs.map((plainText, index) => {
      const id = `b-${String(firstAnchor + index)}`;
      return {
        id,
        anchorId: id,
        type: "paragraph" as const,
        plainText,
        inlines: [{ type: "text" as const, text: plainText }],
      };
    }),
    plainText: paragraphs.join("\n\n"),
  };
};

const seedFullWorkGraph = async () => {
  const workId = createSafeId<"libraryWork">();
  const editionId = createSafeId<"libraryEdition">();
  const revisionId = createSafeId<"libraryRevision">();
  const jobId = createSafeId<"libraryIngestionJob">();
  const sectionId = createSafeId<"librarySection">();
  const coverageId = createSafeId<"libraryEditorialCoverage">();
  const occExactId = createSafeId<"libraryCitationOccurrence">();
  const occSubdivisionId = createSafeId<"libraryCitationOccurrence">();
  const occFalsePrefixId = createSafeId<"libraryCitationOccurrence">();

  createdWorkIds.push(workId);

  await scopedDbA()(async (tx) => {
    await tx.insert(libraryWorks).values({
      id: workId,
      organizationId: ids.orgA,
      title: "Civil Code Commentary",
      authors: ["Novák, J."],
      workKind: "commentary",
      language: "cs",
      jurisdiction: "CZE",
      primaryActEli: "eli/cz/sb/2012/89",
      createdBy: ids.userA1,
      updatedBy: ids.userA1,
    });

    await tx.insert(libraryEditions).values({
      id: editionId,
      organizationId: ids.orgA,
      workId,
      editionLabel: "2nd edition, 2025",
      publicationYear: 2025,
      editorialCutoffDate: "2025-01-01",
      sourceObjectKey: `${ids.orgA}/library/${editionId}/commentary.docx`,
      scanState: "scanned",
      sourceSha256Hex: "a".repeat(64),
      sourceMime: DOCX_MIME_TYPE,
      sourceFilename: "commentary.docx",
      sourceByteSize: 1024,
      createdBy: ids.userA1,
      updatedBy: ids.userA1,
    });

    await tx.insert(libraryRevisions).values({
      id: revisionId,
      organizationId: ids.orgA,
      editionId,
      revisionNumber: 1,
      processorVersion: 1,
      extractorVersion: 1,
      parseStatus: "ready",
      citationStatus: "ready",
      toc: [],
    });

    await tx.insert(libraryIngestionJobs).values({
      id: jobId,
      organizationId: ids.orgA,
      editionId,
      revisionId,
      stage: "parse",
      status: "completed",
    });

    await tx.insert(librarySections).values({
      id: sectionId,
      organizationId: ids.orgA,
      editionId,
      revisionId,
      sectionIndex: 0,
      slug: "par-1729",
      title: "§ 1729 Pre-contractual liability",
      headingLevel: 1,
      ...sectionContent(1),
    });

    await tx.insert(libraryEditorialCoverages).values({
      id: coverageId,
      organizationId: ids.orgA,
      editionId,
      sectionSlug: "par-1729",
      targetJurisdiction: "CZE",
      targetEli: "eli/cz/sb/2012/89",
      targetProvisionAnchor: "par_1729",
      reviewedBy: ids.userA1,
    });

    await tx.insert(libraryCitationOccurrences).values([
      {
        id: occExactId,
        organizationId: ids.orgA,
        editionId,
        revisionId,
        sectionId,
        blockAnchorId: "b-1",
        startOffset: 14,
        endOffset: 20,
        rawText: "§ 1729",
        relation: "comments_on",
        evidence: "heading",
        resolutionStatus: "resolved",
        targetKind: "statute_provision",
        targetJurisdiction: "CZE",
        targetEli: "eli/cz/sb/2012/89",
        targetProvisionAnchor: "par_1729",
        actContextBasis: "edition_primary_act",
        temporalBasis: "editorial_cutoff",
      },
      {
        id: occSubdivisionId,
        organizationId: ids.orgA,
        editionId,
        revisionId,
        sectionId,
        blockAnchorId: "b-1",
        startOffset: 25,
        endOffset: 39,
        rawText: "§ 1729 odst. 1",
        relation: "cites",
        evidence: "prose",
        resolutionStatus: "resolved",
        targetKind: "statute_provision",
        targetJurisdiction: "CZE",
        targetEli: "eli/cz/sb/2012/89",
        targetProvisionAnchor: "par_1729-odst_1",
        actContextBasis: "edition_primary_act",
        temporalBasis: "editorial_cutoff",
      },
      {
        id: occFalsePrefixId,
        organizationId: ids.orgA,
        editionId,
        revisionId,
        sectionId,
        blockAnchorId: "b-1",
        startOffset: 0,
        endOffset: 7,
        rawText: "§ 17290",
        relation: "cites",
        evidence: "prose",
        resolutionStatus: "resolved",
        targetKind: "statute_provision",
        targetJurisdiction: "CZE",
        targetEli: "eli/cz/sb/2012/89",
        targetProvisionAnchor: "par_17290",
        actContextBasis: "edition_primary_act",
        temporalBasis: "editorial_cutoff",
      },
    ]);
  });

  return { workId, editionId, revisionId, sectionId };
};

describe("internal library schema, RLS, and hierarchical provision lookup", () => {
  test("library OCR follows the uploading organization's processing mode", async () => {
    await executeRowsScopedDb(scopedDbA())(async (tx) => {
      expect(await libraryProcessingMode(tx, ids.orgA)).toBe("off");
      await tx
        .update(organizationSettings)
        .set({ documentProcessingMode: "searchable-text" })
        .where(eq(organizationSettings.organizationId, ids.orgA));
      expect(await libraryProcessingMode(tx, ids.orgA)).toBe("searchable-text");
      expect(await libraryProcessingMode(tx, ids.orgB)).toBe("off");
      await tx
        .update(organizationSettings)
        .set({ documentProcessingMode: "off" })
        .where(eq(organizationSettings.organizationId, ids.orgA));
    });
  });

  // timeout: runs the PDF renderer and pinned OCR models before committing the revision.
  test.skipIf(!isLocalDocumentOcrConfigured())(
    "an OCR-enabled import publishes searchable page text within its organization",
    async () => {
      const { workId, editionId } = await seedFullWorkGraph();
      const revisionId = createSafeId<"libraryRevision">();
      const file = await mixedPdfBook();
      await scopedDbA()(async (tx) => {
        await tx.insert(libraryRevisions).values({
          id: revisionId,
          organizationId: ids.orgA,
          editionId,
          revisionNumber: 2,
          processorVersion: 1,
          extractorVersion: 1,
          parseStatus: "queued",
          citationStatus: "pending",
          toc: [],
        });
        await tx
          .update(organizationSettings)
          .set({ documentProcessingMode: "searchable-text" })
          .where(eq(organizationSettings.organizationId, ids.orgA));
      });
      try {
        const result = await assembleMultiPartLibraryRevision({
          safeDb: executeRowsSafeDb(
            createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
          ),
          organizationId: ids.orgA,
          editionId,
          revisionId,
          replacesRevisionId: null,
          parts: [
            {
              sourceFileId: createSafeId<"librarySourceFile">(),
              logicalPartId: "part-001",
              ordinal: 0,
              partLabel: "Scan",
              volumeLabel: null,
              sha256Hex: "c".repeat(64),
              file,
            },
          ],
          processingMode: await executeRowsScopedDb(scopedDbA())(
            async (tx) => await libraryProcessingMode(tx, ids.orgA),
          ),
          lawReaders: {
            readActProvisions: async () =>
              await Promise.resolve(Result.ok({ type: "not_held" })),
            readHeldLaws: async () =>
              await Promise.resolve(Result.ok(new Map())),
          },
          recordAuditEvent: async () => undefined,
        });
        expect(result.unwrap().parseStatus).toBe("ready");
        const stored = await scopedDbA()(async (tx) => ({
          editions: await tx
            .select({ activeRevisionId: libraryEditions.activeRevisionId })
            .from(libraryEditions)
            .where(eq(libraryEditions.id, editionId)),
          hits: await tx
            .select({ id: librarySections.id })
            .from(librarySections)
            .where(
              and(
                eq(librarySections.revisionId, revisionId),
                sql`${librarySections.searchVector} @@ plainto_tsquery('simple', 'printed notice')`,
              ),
            ),
          sections: await tx
            .select()
            .from(librarySections)
            .where(eq(librarySections.revisionId, revisionId))
            .orderBy(librarySections.sectionIndex),
        }));
        expect(stored.editions.at(0)?.activeRevisionId).toBe(revisionId);
        expect(stored.hits).toHaveLength(1);
        expect(
          stored.sections.map((section) => section.plainText).join("\n"),
        ).toContain("Printed notice");
        expect(
          stored.sections.flatMap((section) =>
            section.pageProvenance.map((page) => page.pdfPageIndex),
          ),
        ).toEqual([1, 2, 3]);
        const other = await scopedDbB()(async (tx) =>
          tx
            .select()
            .from(librarySections)
            .where(eq(librarySections.revisionId, revisionId)),
        );
        expect(other).toHaveLength(0);
      } finally {
        await scopedDbA()(async (tx) => {
          await tx
            .update(organizationSettings)
            .set({ documentProcessingMode: "off" })
            .where(eq(organizationSettings.organizationId, ids.orgA));
          await tx.delete(libraryWorks).where(eq(libraryWorks.id, workId));
        });
      }
    },
    60_000,
  );

  test("enforces org-level RLS across all seven library tables and cascades deletion", async () => {
    const { workId, editionId, revisionId, sectionId } =
      await seedFullWorkGraph();

    const orgBRead = await scopedDbB()(async (tx) => ({
      works: await tx
        .select()
        .from(libraryWorks)
        .where(eq(libraryWorks.id, workId)),
      editions: await tx
        .select()
        .from(libraryEditions)
        .where(eq(libraryEditions.id, editionId)),
      revisions: await tx
        .select()
        .from(libraryRevisions)
        .where(eq(libraryRevisions.id, revisionId)),
      jobs: await tx
        .select()
        .from(libraryIngestionJobs)
        .where(eq(libraryIngestionJobs.revisionId, revisionId)),
      sections: await tx
        .select()
        .from(librarySections)
        .where(eq(librarySections.id, sectionId)),
      coverages: await tx
        .select()
        .from(libraryEditorialCoverages)
        .where(eq(libraryEditorialCoverages.editionId, editionId)),
      occurrences: await tx
        .select()
        .from(libraryCitationOccurrences)
        .where(eq(libraryCitationOccurrences.sectionId, sectionId)),
    }));

    expect(orgBRead.works).toHaveLength(0);
    expect(orgBRead.editions).toHaveLength(0);
    expect(orgBRead.revisions).toHaveLength(0);
    expect(orgBRead.jobs).toHaveLength(0);
    expect(orgBRead.sections).toHaveLength(0);
    expect(orgBRead.coverages).toHaveLength(0);
    expect(orgBRead.occurrences).toHaveLength(0);

    // Deleting the work in org A cascades cleanly through every child table.
    const deleted = await scopedDbA()(async (tx) => {
      await tx.delete(libraryWorks).where(eq(libraryWorks.id, workId));
      return {
        editions: await tx
          .select()
          .from(libraryEditions)
          .where(eq(libraryEditions.id, editionId)),
        sections: await tx
          .select()
          .from(librarySections)
          .where(eq(librarySections.id, sectionId)),
        coverages: await tx
          .select()
          .from(libraryEditorialCoverages)
          .where(eq(libraryEditorialCoverages.editionId, editionId)),
        occurrences: await tx
          .select()
          .from(libraryCitationOccurrences)
          .where(eq(libraryCitationOccurrences.sectionId, sectionId)),
      };
    });

    expect(deleted.editions).toHaveLength(0);
    expect(deleted.sections).toHaveLength(0);
    expect(deleted.coverages).toHaveLength(0);
    expect(deleted.occurrences).toHaveLength(0);
  });

  test("matches provision subtrees and ancestors without false numeric prefix hits", async () => {
    await seedFullWorkGraph();

    const subtreeRows = await scopedDbA()(async (tx) =>
      tx
        .select({
          anchor: libraryCitationOccurrences.targetProvisionAnchor,
          relation: libraryCitationOccurrences.relation,
        })
        .from(libraryCitationOccurrences)
        .where(
          and(
            eq(libraryCitationOccurrences.organizationId, ids.orgA),
            eq(libraryCitationOccurrences.targetJurisdiction, "CZE"),
            eq(libraryCitationOccurrences.targetEli, "eli/cz/sb/2012/89"),
            provisionAnchorSubtreeSql(
              libraryCitationOccurrences.targetProvisionAnchor,
              { jurisdiction: "CZE", anchor: "par_1729" },
            ),
          ),
        ),
    );

    const anchors = subtreeRows
      .map((row) => row.anchor ?? "")
      .toSorted((a, b) => {
        if (a < b) {
          return -1;
        }
        return a > b ? 1 : 0;
      });
    expect(anchors).toEqual(["par_1729", "par_1729-odst_1"]);

    const ancestors = provisionAnchorLineage({
      jurisdiction: "CZE",
      anchor: "par_1729-odst_1",
    });
    const ancestorCoverage = await scopedDbA()(async (tx) =>
      tx
        .select({
          anchor: libraryEditorialCoverages.targetProvisionAnchor,
          sectionSlug: libraryEditorialCoverages.sectionSlug,
        })
        .from(libraryEditorialCoverages)
        .where(
          and(
            eq(libraryEditorialCoverages.organizationId, ids.orgA),
            eq(libraryEditorialCoverages.targetJurisdiction, "CZE"),
            eq(libraryEditorialCoverages.targetEli, "eli/cz/sb/2012/89"),
            inArray(libraryEditorialCoverages.targetProvisionAnchor, ancestors),
          ),
        ),
    );

    expect(ancestorCoverage).toEqual([
      { anchor: "par_1729", sectionSlug: "par-1729" },
    ]);
  });

  test("admits DOCX, PDF, and EPUB source formats and rejects unsupported formats", () => {
    const docx = new File(["bytes"], "commentary.docx", {
      type: DOCX_MIME_TYPE,
    });
    const pdf = new File(["bytes"], "commentary.pdf", {
      type: "application/pdf",
    });
    const epub = new File(["bytes"], "commentary.epub", {
      type: "application/epub+zip",
    });
    const txt = new File(["bytes"], "notes.txt", {
      type: "text/plain",
    });

    const docxRes = validateLibrarySourceFormat(docx);
    expect(Result.isOk(docxRes)).toBe(true);
    if (Result.isOk(docxRes)) {
      expect(docxRes.value).toBe("docx");
    }

    const pdfRes = validateLibrarySourceFormat(pdf);
    expect(Result.isOk(pdfRes)).toBe(true);
    if (Result.isOk(pdfRes)) {
      expect(pdfRes.value).toBe("pdf");
    }

    const epubRes = validateLibrarySourceFormat(epub);
    expect(Result.isOk(epubRes)).toBe(true);
    if (Result.isOk(epubRes)) {
      expect(epubRes.value).toBe("epub");
    }

    const txtRes = validateLibrarySourceFormat(txt);
    expect(Result.isError(txtRes)).toBe(true);
    if (Result.isError(txtRes)) {
      expect(txtRes.error.status).toBe(400);
      expect(txtRes.error.code).toBe(LIBRARY_UNSUPPORTED_FORMAT_CODE);
    }
  });

  test("supports section-scoped library-edition annotations with org RLS, visibility, and work cascade", async () => {
    const graph = await seedFullWorkGraph();
    const noopAudit = async () => undefined;

    const safeDbA1 = executeRowsSafeDb(
      createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    );
    const safeDbA2 = executeRowsSafeDb(
      createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA2),
    );
    const safeDbB1 = executeRowsSafeDb(
      createSafeDb(testDb, [ids.wsB1], ids.orgB, ids.userB1),
    );

    const createPrivate = async (...spans: ReaderTextQuoteSelector[]) =>
      Result.gen(async function* () {
        return yield* createReaderAnnotationHandler({
          body: {
            kind: "highlight",
            color: "yellow",
            style: "highlight",
            visibility: "private",
            targetId: graph.editionId,
            targetType: "library-edition",
            spans,
          },
          organizationId: ids.orgA,
          placement: {
            type: "library-edition",
            editionId: graph.editionId,
            revisionId: graph.revisionId,
            sectionId: graph.sectionId,
          },
          recordAuditEvent: noopAudit,
          replayIdentity: "spans",
          safeDb: safeDbA1,
          userId: ids.userA1,
        });
      });
    // A group whose second span has no context and stands in two places.
    const ambiguous = (
      await createPrivate(
        {
          blockAnchorId: "b-1",
          startOffset: 32,
          endOffset: 40,
          quote: "odst. 1.",
          quotePrefix: "",
          quoteSuffix: "",
        },
        {
          blockAnchorId: "b-2",
          startOffset: 0,
          endOffset: 6,
          quote: "§ 1729",
          quotePrefix: "",
          quoteSuffix: "",
        },
      )
    ).unwrap();
    const privateId = (
      await createPrivate({
        blockAnchorId: "b-1",
        startOffset: 0,
        endOffset: 10,
        quote: "Commentary",
        quotePrefix: "",
        quoteSuffix: " on § 1729 and § 1729 odst. 1.",
      })
    ).unwrap().id;

    const revised = {
      editionId: graph.editionId,
      revisionId: createSafeId<"libraryRevision">(),
      sectionId: createSafeId<"librarySection">(),
    };
    const viewers = {
      owner: { organizationId: ids.orgA, userId: ids.userA1, safeDb: safeDbA1 },
      colleague: {
        organizationId: ids.orgA,
        userId: ids.userA2,
        safeDb: safeDbA2,
      },
      outside: {
        organizationId: ids.orgB,
        userId: ids.userB1,
        safeDb: safeDbB1,
      },
    };
    const list = async (
      viewer: keyof typeof viewers,
      librarySection: typeof revised,
      page?: { limit: number; cursor?: string },
    ) =>
      Result.gen(async function* () {
        return yield* listLibrarySectionAnnotationsHandler({
          ...viewers[viewer],
          librarySection,
          query: {
            ...page,
            targetId: graph.editionId,
            targetType: "library-edition",
          },
        });
      });
    expect((await list("owner", graph)).unwrap().items).toHaveLength(3);
    expect((await list("colleague", graph)).unwrap().items).toHaveLength(0);
    await scopedDbA()(async (tx) => {
      await tx.insert(libraryRevisions).values({
        id: revised.revisionId,
        organizationId: ids.orgA,
        editionId: graph.editionId,
        revisionNumber: 2,
        parseStatus: "ready",
      });
      await tx.insert(librarySections).values({
        id: revised.sectionId,
        organizationId: ids.orgA,
        editionId: graph.editionId,
        revisionId: revised.revisionId,
        sectionIndex: 1,
        slug: "par-1729",
        title: "§ 1729 Pre-contractual liability",
        headingLevel: 1,
        ...sectionContent(8),
      });
    });
    expect((await list("owner", revised)).unwrap().items).toHaveLength(0);
    await scopedDbA()(async (tx) => {
      await tx
        .update(libraryEditions)
        .set({ activeRevisionId: revised.revisionId })
        .where(eq(libraryEditions.id, graph.editionId));
    });
    const original = {
      slug: "par-1729",
      logicalPartId: null,
      plainText: sectionContent(1).plainText,
    };
    const setOriginal = async (
      change: Partial<typeof librarySections.$inferInsert>,
    ) =>
      scopedDbA()(async (tx) => {
        await tx
          .update(librarySections)
          .set({ ...original, ...change })
          .where(eq(librarySections.id, graph.sectionId));
      });
    const inherited = [
      ...ambiguous.ids.map((id) => ({
        id,
        placement: { status: "unplaced", reason: "quote_ambiguous" },
      })),
      {
        id: privateId,
        blockAnchorId: "b-8",
        quote: "Commentary",
        mine: true,
        placement: { status: "placed" },
      },
    ];
    // Without its section, a mark is listed where the section stood.
    const removed = inherited.map(({ id }) => ({
      id,
      placement: { status: "unplaced", reason: "section_removed" },
    }));
    for (const change of [
      { slug: "different-section" },
      { logicalPartId: "another-part" },
    ]) {
      await setOriginal(change);
      expect((await list("owner", revised)).unwrap().items).toMatchObject(
        removed,
      );
    }
    // Another reading of the text is no other section, and neither is the
    // prefix a second file gives to the slugs of an edition.
    const setRevised = async (slug: string, logicalPartId: string | null) =>
      scopedDbA()(async (tx) => {
        await tx
          .update(librarySections)
          .set({ slug, logicalPartId })
          .where(eq(librarySections.id, revised.sectionId));
      });
    await setOriginal({
      plainText: `${original.plainText} Different ending.`,
    });
    expect((await list("owner", revised)).unwrap().items).toMatchObject(
      inherited,
    );
    for (const [before, after] of [
      ["par-1729", "part-1--par-1729"],
      ["part-1--par-1729", "par-1729"],
    ] as const) {
      await setOriginal({ slug: before, logicalPartId: "part-1" });
      await setRevised(after, "part-1");
      expect((await list("owner", revised)).unwrap().items).toMatchObject(
        inherited,
      );
      await setRevised(after, "part-2");
      expect((await list("owner", revised)).unwrap().items).toMatchObject(
        removed,
      );
    }
    await setOriginal({});
    await setRevised("par-1729", null);
    expect((await list("colleague", revised)).unwrap().items).toHaveLength(0);
    // A group is unplaced whole even when the page boundary falls between its
    // two spans.
    const paged: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof list>> = await list(
        "owner",
        revised,
        { limit: 1, ...(cursor === null ? {} : { cursor }) },
      );
      const { items, nextCursor } = page.unwrap();
      paged.push(...items.map((item) => item.id));
      cursor = nextCursor;
    } while (cursor !== null);
    expect(paged).toEqual(inherited.map(({ id }) => id));
    // Sharing makes it visible to colleagues in org A, never to org B.
    const sharedUpdate = await Result.gen(async function* () {
      return yield* updateReaderAnnotationHandler({
        annotationId: privateId,
        change: { change: "visibility", visibility: "shared" },
        organizationId: ids.orgA,
        reach: { type: "library-edition", editionId: graph.editionId },
        recordAuditEvent: noopAudit,
        safeDb: safeDbA1,
        userId: ids.userA1,
      });
    });
    expect(Result.isOk(sharedUpdate)).toBe(true);
    expect((await list("colleague", revised)).unwrap().items).toMatchObject([
      {
        id: privateId,
        blockAnchorId: "b-8",
        visibility: "shared",
        mine: false,
      },
    ]);

    expect((await list("colleague", graph)).unwrap().items).toHaveLength(1);
    expect((await list("outside", revised)).unwrap().items).toHaveLength(0);

    // Colleague cannot delete author's shared highlight.
    const rogueDelete = await Result.gen(async function* () {
      return yield* deleteReaderAnnotationHandler({
        annotationId: privateId,
        organizationId: ids.orgA,
        reach: { type: "library-edition", editionId: graph.editionId },
        recordAuditEvent: noopAudit,
        safeDb: safeDbA2,
        userId: ids.userA2,
      });
    });
    expect(Result.isError(rogueDelete)).toBe(true);

    expect((await list("owner", revised)).unwrap().items).toMatchObject(
      inherited,
    );
    const ownerDelete = await Result.gen(async function* () {
      return yield* deleteReaderAnnotationHandler({
        annotationId: privateId,
        organizationId: ids.orgA,
        reach: { type: "library-edition", editionId: graph.editionId },
        recordAuditEvent: noopAudit,
        safeDb: safeDbA1,
        userId: ids.userA1,
      });
    });
    expect(Result.isOk(ownerDelete)).toBe(true);
    expect((await list("owner", revised)).unwrap().items).toMatchObject(
      inherited.slice(0, -1),
    );
    const surviving = await testDb
      .select({ id: legalReaderAnnotations.id })
      .from(legalReaderAnnotations)
      .where(eq(legalReaderAnnotations.targetId, graph.editionId));
    expect(surviving.map(({ id }) => id).toSorted()).toEqual(
      ambiguous.ids.toSorted(),
    );

    // Deleting the parent library work cascades to legal_reader_annotations.
    await scopedDbA()(async (tx) => {
      await tx.delete(libraryWorks).where(eq(libraryWorks.id, graph.workId));
    });
    const remaining = await testDb
      .select({ id: legalReaderAnnotations.id })
      .from(legalReaderAnnotations)
      .where(inArray(legalReaderAnnotations.id, ambiguous.ids));
    expect(remaining).toHaveLength(0);
  });

  test("resolves hierarchical provision and decision backlinks across active revisions with org RLS", async () => {
    const graph = await seedFullWorkGraph();
    const fakeDecisionId = "22222222-2222-4222-8222-222222222222";

    // Activate revision and add a case-law decision occurrence in the section.
    await scopedDbA()(async (tx) => {
      await tx
        .update(libraryEditions)
        .set({ activeRevisionId: graph.revisionId })
        .where(eq(libraryEditions.id, graph.editionId));

      await tx.insert(libraryCitationOccurrences).values({
        id: createSafeId<"libraryCitationOccurrence">(),
        organizationId: ids.orgA,
        editionId: graph.editionId,
        revisionId: graph.revisionId,
        sectionId: graph.sectionId,
        blockAnchorId: "b-1",
        startOffset: 0,
        endOffset: 16,
        rawText: "25 Cdo 1234/2020",
        relation: "cites",
        evidence: "prose",
        resolutionStatus: "resolved",
        targetKind: "case_law_decision",
        targetJurisdiction: "CZE",
        targetDecisionId: fakeDecisionId,
        targetReferenceLabel: "25 Cdo 1234/2020",
        actContextBasis: "none",
        temporalBasis: "unknown",
      });

      // What a citation means is stored even where it could not be confirmed.
      await tx.insert(libraryCitationOccurrences).values({
        id: createSafeId<"libraryCitationOccurrence">(),
        organizationId: ids.orgA,
        editionId: graph.editionId,
        revisionId: graph.revisionId,
        sectionId: graph.sectionId,
        blockAnchorId: "b-1",
        startOffset: 0,
        endOffset: 6,
        rawText: "§ 1801",
        relation: "cites",
        evidence: "prose",
        resolutionStatus: "unresolved",
        targetKind: "statute_provision",
        targetJurisdiction: "CZE",
        targetEli: "eli/cz/sb/2012/89",
        targetProvisionAnchor: "par_1801",
        actContextBasis: "edition_primary_act",
        temporalBasis: "unknown",
      });
    });

    const safeDbA = createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
    const safeDbB = createSafeDb(testDb, [ids.wsB1], ids.orgB, ids.userB1);

    // Query with full publisher URL ELI on child anchor par_1729-odst_1 hits editorial coverage on par_1729.
    const provisionHitsA = await findLibraryBacklinksForProvision({
      safeDb: safeDbA,
      organizationId: ids.orgA,
      jurisdiction: "CZE",
      eli: "https://www.e-sbirka.cz/eli/cz/sb/2012/89",
      anchor: "par_1729-odst_1",
    });
    expect(Result.isOk(provisionHitsA)).toBe(true);
    if (Result.isOk(provisionHitsA)) {
      expect(provisionHitsA.value).toHaveLength(1);
      expect(provisionHitsA.value[0]?.matchKind).toBe("editorial_coverage");
      expect(provisionHitsA.value[0]?.sectionId).toBe(graph.sectionId);
    }

    // False numeric prefix par_17290 does not match par_1729 commentary.
    const falsePrefixHits = await findLibraryBacklinksForProvision({
      safeDb: safeDbA,
      organizationId: ids.orgA,
      jurisdiction: "CZE",
      eli: "eli/cz/sb/2012/89",
      anchor: "par_17290",
    });
    expect(Result.isOk(falsePrefixHits)).toBe(true);
    if (Result.isOk(falsePrefixHits)) {
      expect(falsePrefixHits.value).toHaveLength(1);
      expect(falsePrefixHits.value[0]?.matchKind).toBe("citation_occurrence");
    }

    const unconfirmedHits = await findLibraryBacklinksForProvision({
      safeDb: safeDbA,
      organizationId: ids.orgA,
      jurisdiction: "CZE",
      eli: "eli/cz/sb/2012/89",
      anchor: "par_1801",
    });
    expect(unconfirmedHits.unwrap()).toEqual([]);

    // Org B sees zero backlinks.
    const provisionHitsB = await findLibraryBacklinksForProvision({
      safeDb: safeDbB,
      organizationId: ids.orgB,
      jurisdiction: "CZE",
      eli: "eli/cz/sb/2012/89",
      anchor: "par_1729",
    });
    expect(Result.isOk(provisionHitsB)).toBe(true);
    if (Result.isOk(provisionHitsB)) {
      expect(provisionHitsB.value).toHaveLength(0);
    }

    // Case-law decision backlink resolves for org A and stays hidden for org B.
    const decisionHitsA = await findLibraryBacklinksForDecision({
      safeDb: safeDbA,
      organizationId: ids.orgA,
      decisionId: fakeDecisionId,
    });
    expect(Result.isOk(decisionHitsA)).toBe(true);
    if (Result.isOk(decisionHitsA)) {
      expect(decisionHitsA.value).toHaveLength(1);
      expect(decisionHitsA.value[0]?.sectionId).toBe(graph.sectionId);
    }

    const decisionHitsB = await findLibraryBacklinksForDecision({
      safeDb: safeDbB,
      organizationId: ids.orgB,
      decisionId: fakeDecisionId,
    });
    expect(Result.isOk(decisionHitsB)).toBe(true);
    if (Result.isOk(decisionHitsB)) {
      expect(decisionHitsB.value).toHaveLength(0);
    }
  });
});
