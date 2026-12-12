import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { LIBRARY_UNSUPPORTED_FORMAT_CODE } from "@stll/api-contract/library";

import {
  legalReaderAnnotations,
  libraryCitationOccurrences,
  libraryEditions,
  libraryEditorialCoverages,
  libraryIngestionJobs,
  libraryRevisions,
  librarySections,
  libraryWorks,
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
import { listReaderAnnotationsHandler } from "@/api/lib/legal-search/reader-annotations/list";
import { updateReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/update";
import { validateLibrarySourceFormat } from "@/api/lib/library/source-upload";
import { DOCX_MIME_TYPE } from "@/api/mime-types";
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

afterAll(async () => {
  if (createdWorkIds.length > 0) {
    await testDb
      .delete(libraryWorks)
      .where(inArray(libraryWorks.id, createdWorkIds));
  }
  await releaseRlsFixture();
});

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
      blocks: [
        {
          id: "b-1",
          anchorId: "b-1",
          type: "paragraph",
          plainText: "Commentary on § 1729 and § 1729 odst. 1.",
          inlines: [
            {
              type: "text",
              text: "Commentary on § 1729 and § 1729 odst. 1.",
            },
          ],
        },
      ],
      notes: [],
      pageProvenance: [],
      plainText: "Commentary on § 1729 and § 1729 odst. 1.",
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

  test("enforces DOCX-only source format admission in Slices 1-5", () => {
    const docx = new File(["bytes"], "commentary.docx", {
      type: DOCX_MIME_TYPE,
    });
    const pdf = new File(["bytes"], "commentary.pdf", {
      type: "application/pdf",
    });
    const epub = new File(["bytes"], "commentary.epub", {
      type: "application/epub+zip",
    });

    expect(Result.isOk(validateLibrarySourceFormat(docx))).toBe(true);

    const pdfRes = validateLibrarySourceFormat(pdf);
    expect(Result.isError(pdfRes)).toBe(true);
    if (Result.isError(pdfRes)) {
      expect(pdfRes.error.status).toBe(400);
      expect(pdfRes.error.code).toBe(LIBRARY_UNSUPPORTED_FORMAT_CODE);
    }

    const epubRes = validateLibrarySourceFormat(epub);
    expect(Result.isError(epubRes)).toBe(true);
    if (Result.isError(epubRes)) {
      expect(epubRes.error.code).toBe(LIBRARY_UNSUPPORTED_FORMAT_CODE);
    }
  });

  test("supports section-scoped library-edition annotations with org RLS, visibility, and work cascade", async () => {
    const graph = await seedFullWorkGraph();
    const noopAudit = async () => undefined;

    const safeDbA1 = createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
    const safeDbA2 = createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA2);
    const safeDbB1 = createSafeDb(testDb, [ids.wsB1], ids.orgB, ids.userB1);

    const createdPrivate = await Result.gen(async function* () {
      return yield* createReaderAnnotationHandler({
        body: {
          kind: "highlight",
          color: "yellow",
          style: "highlight",
          visibility: "private",
          targetId: graph.editionId,
          targetType: "library-edition",
          spans: [
            {
              blockAnchorId: "b-1",
              startOffset: 0,
              endOffset: 5,
              quote: "Komen",
              quotePrefix: "",
              quoteSuffix: "tář",
            },
          ],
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
    expect(Result.isOk(createdPrivate)).toBe(true);
    const privateId = Result.isOk(createdPrivate)
      ? createdPrivate.value.id
      : createSafeId<"legalReaderAnnotation">();

    // Author sees their private highlight; colleague in org A does not yet.
    const listA1Before = await Result.gen(async function* () {
      return yield* listReaderAnnotationsHandler({
        librarySection: {
          editionId: graph.editionId,
          revisionId: graph.revisionId,
          sectionId: graph.sectionId,
        },
        organizationId: ids.orgA,
        query: { targetId: graph.editionId, targetType: "library-edition" },
        safeDb: safeDbA1,
        userId: ids.userA1,
      });
    });
    expect(Result.isOk(listA1Before)).toBe(true);
    if (Result.isOk(listA1Before)) {
      expect(listA1Before.value.items).toHaveLength(1);
    }

    const listA2Before = await Result.gen(async function* () {
      return yield* listReaderAnnotationsHandler({
        librarySection: {
          editionId: graph.editionId,
          revisionId: graph.revisionId,
          sectionId: graph.sectionId,
        },
        organizationId: ids.orgA,
        query: { targetId: graph.editionId, targetType: "library-edition" },
        safeDb: safeDbA2,
        userId: ids.userA2,
      });
    });
    expect(Result.isOk(listA2Before)).toBe(true);
    if (Result.isOk(listA2Before)) {
      expect(listA2Before.value.items).toHaveLength(0);
    }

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

    const listA2After = await Result.gen(async function* () {
      return yield* listReaderAnnotationsHandler({
        librarySection: {
          editionId: graph.editionId,
          revisionId: graph.revisionId,
          sectionId: graph.sectionId,
        },
        organizationId: ids.orgA,
        query: { targetId: graph.editionId, targetType: "library-edition" },
        safeDb: safeDbA2,
        userId: ids.userA2,
      });
    });
    expect(Result.isOk(listA2After)).toBe(true);
    if (Result.isOk(listA2After)) {
      expect(listA2After.value.items).toHaveLength(1);
    }

    const listOrgB = await Result.gen(async function* () {
      return yield* listReaderAnnotationsHandler({
        librarySection: {
          editionId: graph.editionId,
          revisionId: graph.revisionId,
          sectionId: graph.sectionId,
        },
        organizationId: ids.orgB,
        query: { targetId: graph.editionId, targetType: "library-edition" },
        safeDb: safeDbB1,
        userId: ids.userB1,
      });
    });
    expect(Result.isOk(listOrgB)).toBe(true);
    if (Result.isOk(listOrgB)) {
      expect(listOrgB.value.items).toHaveLength(0);
    }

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

    // Deleting the parent library work cascades to legal_reader_annotations.
    await scopedDbA()(async (tx) => {
      await tx.delete(libraryWorks).where(eq(libraryWorks.id, graph.workId));
    });
    const remaining = await testDb
      .select({ id: legalReaderAnnotations.id })
      .from(legalReaderAnnotations)
      .where(eq(legalReaderAnnotations.id, privateId));
    expect(remaining).toHaveLength(0);
  });
});
