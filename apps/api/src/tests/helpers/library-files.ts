import { panic, Result } from "better-result";
import { expect, spyOn } from "bun:test";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";

import {
  libraryEditions,
  libraryIngestionJobs,
  libraryRevisionParts,
  libraryRevisions,
  librarySections,
  librarySourceFiles,
  libraryWorks,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import markSection from "@/api/handlers/library/editions/annotations/create";
import listSectionMarks from "@/api/handlers/library/editions/annotations/list";
import createEdition from "@/api/handlers/library/editions/create";
import readAgain from "@/api/handlers/library/editions/readings/create";
import searchEdition from "@/api/handlers/library/editions/search";
import importFiles from "@/api/handlers/library/imports/create";
import commitUploads from "@/api/handlers/library/imports/uploads/commits/create";
import listWorks from "@/api/handlers/library/list";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import {
  LIBRARY_MARKDOWN_WORKER_MODE,
  markdownWorkerReplyOf,
} from "@/api/lib/library/markdown-worker-protocol";
import { libraryImportUploadKey } from "@/api/lib/library/source-upload";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import * as extractContent from "@/api/lib/search/extract-content";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { interceptSafeDb } from "@/api/tests/helpers/intercept-safe-db";
import { seedLibraryEditions } from "@/api/tests/helpers/library-editions";
import { libraryActor } from "@/api/tests/helpers/library-rls-actor";
import { executeRowsScopedDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import type { getRlsFixture } from "@/api/tests/security/rls-fixture";

/** The ways a book comes in, and the ways a file is added to it. */
export const LIBRARY_BOOK_ORIGINS = ["edition", "import"] as const;
export const LIBRARY_FILE_ROUTES = ["direct", "uploaded"] as const;

/** A Markdown file with one section of text for each heading. */
export const libraryFileOf = (name: string, headings: readonly string[]) =>
  new File(
    [
      headings
        .map((heading) => `# ${heading}\n\nText ${heading}.\n`)
        .join("\n"),
    ],
    `${name}.md`,
    { type: MARKDOWN_MIME_TYPE },
  );

type RlsFixture = Awaited<ReturnType<typeof getRlsFixture>>;

/**
 * Reads a book in Markdown here instead of in a process of its own, which
 * takes a second to start for every file. `ingest-markdown.test.ts` reads
 * books through that process.
 */
const readBooksInThisProcess = () => {
  const inWorker = extractContent.runExtractionBinaryWorker;
  return spyOn(extractContent, "runExtractionBinaryWorker").mockImplementation(
    async (run) => {
      const [mode, , ...readerOrigins] = run.args ?? [];
      if (mode !== LIBRARY_MARKDOWN_WORKER_MODE) {
        return await inWorker(run);
      }
      const bytes = await new Response(run.stdin).bytes();
      const reply = markdownWorkerReplyOf(bytes, new Set(readerOrigins));
      return Result.ok(new TextEncoder().encode(JSON.stringify(reply)));
    },
  );
};

/** One work whose books are imported, read and marked through the handlers. */
export const withLibraryFiles = async (
  fixture: RlsFixture,
  run: (library: Awaited<ReturnType<typeof openLibrary>>) => Promise<void>,
) => {
  const store = startFakeS3();
  const reader = readBooksInThisProcess();
  try {
    const library = await openLibrary(fixture, store);
    try {
      await run(library);
    } finally {
      await fixture.testDb
        .delete(libraryWorks)
        .where(eq(libraryWorks.id, library.workId));
    }
  } finally {
    reader.mockRestore();
    store.stop();
  }
};

const openLibrary = async (
  fixture: RlsFixture,
  store: ReturnType<typeof startFakeS3>,
) => {
  const { testDb } = fixture;
  const { organizationId, userId, context, eventsOf } = libraryActor(fixture);
  const owner = (route: string) =>
    context({ role: "owner", method: "POST", route });
  const { workId } = await seedLibraryEditions({
    scope: executeRowsScopedDb(owner("/v1/library/works").scopedDb),
    organizationId,
    actorUserId: userId,
  });
  // What the import dialog proposes: the first file of every import is part 1.
  const partsOf = (...files: File[]) =>
    files.map(({ name }, fileIndex) => ({
      fileIndex,
      logicalPartId: `part-00${fileIndex + 1}`,
      partLabel: name,
    }));
  const direct = async (manifest: object, ...files: File[]) =>
    await importFiles.handler(
      createTestHandlerContext<Parameters<typeof importFiles.handler>[0]>({
        ...owner("/v1/library/imports/commit"),
        body: v.parse(importFiles.config.body, {
          files,
          manifestJson: JSON.stringify({
            ...manifest,
            parts: partsOf(...files),
          }),
        }),
      }),
    );
  const uploaded = async (manifest: object, file: File) => {
    const uploadId = createSafeId<"libraryImportUpload">();
    store.put(
      envBase.S3_BUCKET,
      libraryImportUploadKey({ organizationId, uploadId }),
      new Uint8Array(await file.arrayBuffer()),
      MARKDOWN_MIME_TYPE,
    );
    return await commitUploads.handler(
      createTestHandlerContext<Parameters<typeof commitUploads.handler>[0]>({
        ...owner("/v1/library/imports/uploads/commit"),
        body: v.parse(commitUploads.config.body, {
          uploads: [
            {
              uploadId,
              fileName: sanitizeFilename(file.name),
              mimeType: MARKDOWN_MIME_TYPE,
            },
          ],
          manifest: { ...manifest, parts: partsOf(file) },
        }),
      }),
    );
  };
  const revisionOf = async (
    editionId: SafeId<"libraryEdition">,
    revisionNumber: number,
  ) => {
    const [revision] = await testDb
      .select({ id: libraryRevisions.id })
      .from(libraryRevisions)
      .where(
        and(
          eq(libraryRevisions.editionId, editionId),
          eq(libraryRevisions.revisionNumber, revisionNumber),
        ),
      );
    return revision?.id ?? panic("The revision was not stored");
  };
  const listedFile = async (
    revisionId: SafeId<"libraryRevision">,
    name: string,
  ) => {
    const [file] = await testDb
      .select({ id: librarySourceFiles.id })
      .from(libraryRevisionParts)
      .innerJoin(
        librarySourceFiles,
        eq(librarySourceFiles.id, libraryRevisionParts.sourceFileId),
      )
      .where(
        and(
          eq(libraryRevisionParts.revisionId, revisionId),
          eq(librarySourceFiles.filename, name),
        ),
      );
    return file?.id ?? panic("The file is not listed");
  };
  const unlistFile = async (
    revisionId: SafeId<"libraryRevision">,
    sourceFileId: SafeId<"librarySourceFile">,
  ) => {
    await testDb
      .delete(libraryRevisionParts)
      .where(
        and(
          eq(libraryRevisionParts.revisionId, revisionId),
          eq(libraryRevisionParts.sourceFileId, sourceFileId),
        ),
      );
  };
  const activeSections = async (editionId: SafeId<"libraryEdition">) =>
    await testDb
      .select({
        id: librarySections.id,
        title: librarySections.title,
        blocks: librarySections.blocks,
      })
      .from(librarySections)
      .innerJoin(
        libraryEditions,
        eq(libraryEditions.activeRevisionId, librarySections.revisionId),
      )
      .where(eq(libraryEditions.id, editionId))
      .orderBy(librarySections.sectionIndex);
  const editionBeingRead = async () => {
    const [running] = await testDb
      .select({ editionId: libraryRevisions.editionId })
      .from(libraryRevisions)
      .innerJoin(
        libraryEditions,
        eq(libraryEditions.id, libraryRevisions.editionId),
      )
      .where(
        and(
          eq(libraryEditions.workId, workId),
          eq(libraryRevisions.parseStatus, "processing"),
        ),
      );
    return running?.editionId ?? panic("No reading is recorded");
  };
  const readAgainInput = (
    editionId: SafeId<"libraryEdition">,
    {
      role = "owner",
      organization = "own",
      onStep,
    }: {
      role?: "intern" | "owner";
      organization?: "other" | "own";
      /** Called whenever the reading is about to touch the database. */
      onStep?: () => Promise<void>;
    } = {},
  ) => {
    const own = context({
      role,
      method: "POST",
      route: "/v1/library/editions/:editionId/readings",
    });
    const { orgB, userB1 } = fixture.ids;
    const actor =
      organization === "own"
        ? own
        : {
            ...own,
            session: { activeOrganizationId: orgB },
            user: { id: userB1 },
            safeDb: createSafeDb(testDb, [], orgB, userB1),
          };
    const observed = interceptSafeDb(actor.safeDb, (run) => async (...call) => {
      await onStep?.();
      return await run(...call);
    });
    return createTestHandlerContext<Parameters<typeof readAgain.handler>[0]>({
      ...actor,
      safeDb: observed,
      params: { editionId },
    });
  };
  return {
    workId,
    /** Puts a note on the only place of these words in the book. */
    note: async (editionId: SafeId<"libraryEdition">, quote: string) => {
      const [place] = (await activeSections(editionId)).flatMap((section) =>
        section.blocks.flatMap(readerAnchorPiecesOf).flatMap((piece) => {
          const startOffset = piece.text.indexOf(quote);
          return startOffset === -1
            ? []
            : [{ sectionId: section.id, startOffset, ...piece }];
        }),
      );
      const { sectionId, anchorId, startOffset } =
        place ?? panic("The book does not hold the words");
      const answer = await markSection.handler(
        createTestHandlerContext<Parameters<typeof markSection.handler>[0]>({
          ...owner("/v1/library/editions/:editionId/sections/:sectionId"),
          params: { editionId, sectionId },
          body: v.parse(markSection.config.body, {
            kind: "comment",
            body: `Poznámka: ${quote}`,
            spans: [
              {
                blockAnchorId: anchorId,
                startOffset,
                endOffset: startOffset + quote.length,
                quote,
              },
            ],
          }),
        }),
      );
      expect(answer).toMatchObject({ ids: [expect.any(String)] });
    },
    /** The marks a reader is shown, by the title of their section. */
    marks: async (editionId: SafeId<"libraryEdition">) => {
      const shown: { title: string | null; quote: string; status: string }[] =
        [];
      for (const { id, title } of await activeSections(editionId)) {
        const { items } = v.parse(
          v.object({
            items: v.array(
              v.object({
                quote: v.string(),
                placement: v.object({ status: v.string() }),
              }),
            ),
          }),
          // db-await-in-loop: a reader opens the sections one by one
          await listSectionMarks.handler(
            createTestHandlerContext<
              Parameters<typeof listSectionMarks.handler>[0]
            >({
              ...context({
                role: "owner",
                method: "GET",
                route: "/v1/library/editions/:editionId/sections/:sectionId",
              }),
              params: { editionId, sectionId: id },
              query: {},
            }),
          ),
        );
        shown.push(
          ...items.map(({ quote, placement: { status } }) => ({
            title,
            quote,
            status,
          })),
        );
      }
      return shown;
    },
    create: async (
      origin: (typeof LIBRARY_BOOK_ORIGINS)[number],
      file: File,
    ) => {
      if (origin === "import") {
        const { editionId } = v.parse(
          v.object({ editionId: v.string() }),
          await direct({ mode: "new_edition", workId }, file),
        );
        return toSafeId<"libraryEdition">(editionId);
      }
      const { edition } = v.parse(
        v.object({ edition: v.object({ id: v.string() }) }),
        await createEdition.handler(
          createTestHandlerContext<Parameters<typeof createEdition.handler>[0]>(
            {
              ...owner("/v1/library/works/:workId/editions"),
              params: { workId },
              body: v.parse(createEdition.config.body, {
                editionLabel: "1. vydání",
                source: file,
              }),
            },
          ),
        ),
      );
      return toSafeId<"libraryEdition">(edition.id);
    },
    add: async (
      route: (typeof LIBRARY_FILE_ROUTES)[number],
      editionId: string,
      file: File,
    ) =>
      await { direct, uploaded }[route](
        { mode: "append_parts", editionId },
        file,
      ),
    /** Reads a new book of several files. */
    importBook: async (...files: File[]) =>
      await direct({ mode: "new_edition", workId }, ...files),
    /**
     * What the list, the search and a second reading answer about the book
     * whose reading is recorded as running.
     */
    askWhileRead: async () => {
      const editionId = await editionBeingRead();
      const asked = context({
        role: "owner",
        method: "GET",
        route: "/v1/library/works",
      });
      const { items } = v.parse(
        v.object({
          items: v.array(
            v.object({
              editions: v.array(
                v.object({
                  id: v.string(),
                  reading: v.object({ status: v.string() }),
                }),
              ),
            }),
          ),
        }),
        await listWorks.handler(
          createTestHandlerContext<Parameters<typeof listWorks.handler>[0]>({
            ...asked,
            query: {},
          }),
        ),
      );
      return {
        listed: items
          .flatMap(({ editions }) => editions)
          .find(({ id }) => id === editionId)?.reading.status,
        searched: await searchEdition.handler(
          createTestHandlerContext<Parameters<typeof searchEdition.handler>[0]>(
            { ...asked, params: { editionId }, query: { query: "Text" } },
          ),
        ),
        readAgain: await readAgain.handler(readAgainInput(editionId)),
      };
    },
    /** Lets this much time pass for every reading of the work's books. */
    letHoursPass: async (hours: number) => {
      await testDb
        .update(libraryRevisions)
        .set({
          updatedAt: sql`${libraryRevisions.updatedAt} - make_interval(hours => ${hours})`,
        })
        .where(
          inArray(
            libraryRevisions.editionId,
            testDb
              .select({ id: libraryEditions.id })
              .from(libraryEditions)
              .where(eq(libraryEditions.workId, workId)),
          ),
        );
    },
    eventsOf,
    /** The store the files of the books lie in. */
    store,
    readAgainInput,
    readAgain: async (...request: Parameters<typeof readAgainInput>) =>
      await readAgain.handler(readAgainInput(...request)),
    /** Says of a revision that so many units of its files are missing. */
    setMissing: async (
      editionId: SafeId<"libraryEdition">,
      missing: number,
      revisionNumber = 1,
    ) => {
      const revisionId = await revisionOf(editionId, revisionNumber);
      const [row] = await testDb
        .select({ manifest: libraryRevisions.completenessManifest })
        .from(libraryRevisions)
        .where(eq(libraryRevisions.id, revisionId));
      const manifest = row?.manifest ?? panic("A read book has a manifest");
      await testDb
        .update(libraryRevisions)
        .set({
          completenessManifest: {
            ...manifest,
            expectedUnits: manifest.extractedUnits + missing,
          },
        })
        .where(eq(libraryRevisions.id, revisionId));
    },
    /** Puts other bytes in the place of a stored file; null takes it away. */
    replaceStored: async (name: string, file: File | null) => {
      const [stored] = await testDb
        .select({ key: librarySourceFiles.objectKey })
        .from(librarySourceFiles)
        .innerJoin(
          libraryRevisionParts,
          eq(libraryRevisionParts.sourceFileId, librarySourceFiles.id),
        )
        .innerJoin(
          libraryEditions,
          eq(libraryEditions.id, libraryRevisionParts.editionId),
        )
        .where(
          and(
            eq(librarySourceFiles.filename, name),
            eq(libraryEditions.workId, workId),
          ),
        );
      const { key } = stored ?? panic("The file is not stored");
      if (file === null) {
        store.objects.delete(`${envBase.S3_BUCKET}/${key}`);
        return;
      }
      store.put(
        envBase.S3_BUCKET,
        key,
        new Uint8Array(await file.arrayBuffer()),
        MARKDOWN_MIME_TYPE,
      );
    },
    /** Adds a reading that started this long ago and has not ended. */
    startReading: async (
      editionId: SafeId<"libraryEdition">,
      hoursAgo: number,
    ) => {
      await testDb.insert(libraryRevisions).values({
        id: createSafeId<"libraryRevision">(),
        organizationId,
        editionId,
        revisionNumber: 50,
        processorVersion: 1,
        parseStatus: "processing",
        citationStatus: "pending",
        toc: [],
        updatedAt: sql`now() - make_interval(hours => ${hoursAgo})`,
      });
    },
    /** What was entered about the book, and how many files are stored. */
    record: async (editionId: SafeId<"libraryEdition">) => ({
      works: await testDb
        .select()
        .from(libraryWorks)
        .where(eq(libraryWorks.id, workId)),
      editions: (
        await testDb
          .select()
          .from(libraryEditions)
          .where(eq(libraryEditions.workId, workId))
      ).map(
        ({ activeRevisionId: _active, updatedAt: _updated, ...row }) => row,
      ),
      files: (
        await testDb
          .selectDistinct({ id: librarySourceFiles.id })
          .from(librarySourceFiles)
          .innerJoin(
            libraryRevisionParts,
            eq(libraryRevisionParts.sourceFileId, librarySourceFiles.id),
          )
          .where(eq(libraryRevisionParts.editionId, editionId))
      ).length,
    }),
    /** Leaves the first revision as it was stored before files were listed. */
    forget: async (editionId: SafeId<"libraryEdition">) => {
      const first = await revisionOf(editionId, 1);
      await testDb
        .update(librarySections)
        .set({ sourceFileId: null, logicalPartId: null })
        .where(eq(librarySections.revisionId, first));
      await testDb
        .delete(libraryRevisionParts)
        .where(eq(libraryRevisionParts.revisionId, first));
    },
    /** Takes a file and its text out of the second revision. */
    leaveOut: async (editionId: SafeId<"libraryEdition">, name: string) => {
      const revisionId = await revisionOf(editionId, 2);
      const sourceFileId = await listedFile(revisionId, name);
      await testDb
        .delete(librarySections)
        .where(
          and(
            eq(librarySections.revisionId, revisionId),
            eq(librarySections.sourceFileId, sourceFileId),
          ),
        );
      await unlistFile(revisionId, sourceFileId);
    },
    /** Takes only the entry of a file out of the second revision. */
    unlist: async (editionId: SafeId<"libraryEdition">, name: string) => {
      const revisionId = await revisionOf(editionId, 2);
      await unlistFile(revisionId, await listedFile(revisionId, name));
    },
    /** The book whose reading is recorded as running. */
    editionBeingRead,
    /** What the newest revision and its job say of their reading. */
    latest: async (editionId: SafeId<"libraryEdition">) => {
      const [newest] = await testDb
        .select({
          id: libraryRevisions.id,
          status: libraryRevisions.parseStatus,
          errorCode: libraryRevisions.errorCode,
          job: libraryIngestionJobs.status,
          attempts: libraryIngestionJobs.attemptCount,
        })
        .from(libraryRevisions)
        .innerJoin(
          libraryIngestionJobs,
          eq(libraryIngestionJobs.revisionId, libraryRevisions.id),
        )
        .where(eq(libraryRevisions.editionId, editionId))
        .orderBy(desc(libraryRevisions.revisionNumber))
        .limit(1);
      const { id, ...reading } = newest ?? panic("The book has no revision");
      const files = await testDb
        .select({ name: librarySourceFiles.filename })
        .from(libraryRevisionParts)
        .innerJoin(
          librarySourceFiles,
          eq(librarySourceFiles.id, libraryRevisionParts.sourceFileId),
        )
        .where(eq(libraryRevisionParts.revisionId, id))
        .orderBy(libraryRevisionParts.ordinal);
      return { ...reading, files: files.map(({ name }) => name) };
    },
    /** What a reader of the edition is shown, in order. */
    read: async (editionId: SafeId<"libraryEdition">) => {
      const [edition] = await testDb
        .select({ revisionId: libraryEditions.activeRevisionId })
        .from(libraryEditions)
        .where(eq(libraryEditions.id, editionId));
      const revisionId = edition?.revisionId ?? panic("A published book");
      return {
        titles: (
          await testDb
            .select({ title: librarySections.title })
            .from(librarySections)
            .where(eq(librarySections.revisionId, revisionId))
            .orderBy(librarySections.sectionIndex)
        ).map(({ title }) => title),
        files: (
          await testDb
            .select({ name: librarySourceFiles.filename })
            .from(libraryRevisionParts)
            .innerJoin(
              librarySourceFiles,
              eq(librarySourceFiles.id, libraryRevisionParts.sourceFileId),
            )
            .where(eq(libraryRevisionParts.revisionId, revisionId))
            .orderBy(libraryRevisionParts.ordinal)
        ).map(({ name }) => name),
      };
    },
  };
};
