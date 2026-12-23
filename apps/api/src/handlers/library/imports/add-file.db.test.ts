import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import fc from "fast-check";
import * as v from "valibot";

import {
  LIBRARY_EDITION_BEING_READ_CODE,
  LIBRARY_EDITION_CHANGED_CODE,
  LIBRARY_EDITION_FILES_INCOMPLETE_CODE,
} from "@stll/api-contract/library";
import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import { assertProperty } from "@stll/property-testing";

import {
  libraryEditions,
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
import importFiles from "@/api/handlers/library/imports/create";
import commitUploads from "@/api/handlers/library/imports/uploads/commits/create";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import { libraryImportUploadKey } from "@/api/lib/library/source-upload";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { interceptSafeDb } from "@/api/tests/helpers/intercept-safe-db";
import { seedLibraryEditions } from "@/api/tests/helpers/library-editions";
import {
  LIBRARY_FORBIDDEN,
  libraryActor,
} from "@/api/tests/helpers/library-rls-actor";
import { executeRowsScopedDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
// timeout: the first suite initializes the shared PGlite schema
beforeAll(async () => {
  fixture = await getRlsFixture();
}, 120_000);
afterAll(releaseRlsFixture);

/** The ways a book comes in, and the ways a file is added to it. */
const ORIGINS = ["edition", "import"] as const;
const ROUTES = ["direct", "uploaded"] as const;

const fileOf = (name: string, headings: readonly string[]) =>
  new File(
    [
      headings
        .map((heading) => `# ${heading}\n\nText ${heading}.\n`)
        .join("\n"),
    ],
    `${name}.md`,
    { type: MARKDOWN_MIME_TYPE },
  );

const withLibrary = async (
  run: (library: Awaited<ReturnType<typeof openLibrary>>) => Promise<void>,
) => {
  const store = startFakeS3();
  try {
    const library = await openLibrary(store);
    try {
      await run(library);
    } finally {
      await fixture.testDb
        .delete(libraryWorks)
        .where(eq(libraryWorks.id, library.workId));
    }
  } finally {
    store.stop();
  }
};

const openLibrary = async (store: ReturnType<typeof startFakeS3>) => {
  const { testDb } = fixture;
  const { organizationId, userId, context, eventsOf } = libraryActor(fixture);
  const owner = (route: string) =>
    context({ role: "owner", method: "POST", route });
  const { workId } = await seedLibraryEditions({
    scope: executeRowsScopedDb(owner("/v1/library/works").scopedDb),
    organizationId,
    actorUserId: userId,
  });
  const partsOf = (file: File) => [
    // What the import dialog proposes for the first file of every import.
    { fileIndex: 0, logicalPartId: "part-001", partLabel: file.name },
  ];
  const direct = async (manifest: object, file: File) =>
    await importFiles.handler(
      createTestHandlerContext<Parameters<typeof importFiles.handler>[0]>({
        ...owner("/v1/library/imports/commit"),
        body: v.parse(importFiles.config.body, {
          files: file,
          manifestJson: JSON.stringify({ ...manifest, parts: partsOf(file) }),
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
            { uploadId, fileName: file.name, mimeType: MARKDOWN_MIME_TYPE },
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
    create: async (origin: (typeof ORIGINS)[number], file: File) => {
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
      route: (typeof ROUTES)[number],
      editionId: string,
      file: File,
    ) =>
      await { direct, uploaded }[route](
        { mode: "append_parts", editionId },
        file,
      ),
    eventsOf,
    readAgain: async (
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
      const observed = interceptSafeDb(
        actor.safeDb,
        (run) =>
          async (...call) => {
            await onStep?.();
            return await run(...call);
          },
      );
      return await readAgain.handler(
        createTestHandlerContext<Parameters<typeof readAgain.handler>[0]>({
          ...actor,
          safeDb: observed,
          params: { editionId },
        }),
      );
    },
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

describe("adding a file to a book", () => {
  test.each(
    ORIGINS.flatMap((origin) =>
      ROUTES.map((route) => [origin, route] as const),
    ),
  )(
    "a book from the %s form keeps its text when a file is added by the %s route",
    async (origin, route) => {
      await withLibrary(async ({ add, create, read }) => {
        const editionId = await create(origin, fileOf("louky", ["Louky"]));
        const answer = await add(route, editionId, fileOf("mraky", ["Mraky"]));
        expect(answer).toMatchObject({ partCount: 2, parseStatus: "ready" });
        expect(await read(editionId)).toEqual({
          titles: ["Louky", "Mraky"],
          files: ["louky.md", "mraky.md"],
        });
      });
    },
  );

  test.each(
    ORIGINS.flatMap((origin) =>
      ROUTES.map((route) => [origin, route] as const),
    ),
  )(
    "notes in a book from the %s form stay when files are added by the %s route",
    async (origin, route) => {
      await withLibrary(async ({ add, create, marks, note }) => {
        const editionId = await create(origin, fileOf("louky", ["Louky"]));
        await note(editionId, "Text Louky");
        await add(route, editionId, fileOf("mraky", ["Mraky"]));
        await note(editionId, "Text Mraky");
        await add(route, editionId, fileOf("reky", ["Řeky"]));
        expect(await marks(editionId)).toEqual([
          { title: "Louky", quote: "Text Louky", status: "placed" },
          { title: "Mraky", quote: "Text Mraky", status: "placed" },
        ]);
      });
    },
  );

  test("notes stay in an edition stored without its list of files", async () => {
    await withLibrary(async ({ add, create, forget, marks, note }) => {
      const editionId = await create("edition", fileOf("louky", ["Louky"]));
      await note(editionId, "Text Louky");
      await forget(editionId);
      await add("direct", editionId, fileOf("mraky", ["Mraky"]));
      expect(await marks(editionId)).toEqual([
        { title: "Louky", quote: "Text Louky", status: "placed" },
      ]);
    });
  });

  test("an edition stored without its list of files gets the list, and its text stays", async () => {
    await withLibrary(async ({ add, create, forget, read }) => {
      const editionId = await create("edition", fileOf("louky", ["Louky"]));
      await forget(editionId);
      await add("direct", editionId, fileOf("mraky", ["Mraky"]));
      expect(await read(editionId)).toEqual({
        titles: ["Louky", "Mraky"],
        files: ["louky.md", "mraky.md"],
      });
    });
  });

  test("a file the active revision was made without returns with the next one", async () => {
    await withLibrary(async ({ add, create, forget, leaveOut, read }) => {
      const editionId = await create("edition", fileOf("louky", ["Louky"]));
      await add("direct", editionId, fileOf("mraky", ["Mraky"]));
      await leaveOut(editionId, "louky.md");
      await forget(editionId);
      expect(await read(editionId)).toEqual({
        titles: ["Mraky"],
        files: ["mraky.md"],
      });
      await add("direct", editionId, fileOf("reky", ["Řeky"]));
      expect(await read(editionId)).toEqual({
        titles: ["Louky", "Mraky", "Řeky"],
        files: ["louky.md", "mraky.md", "reky.md"],
      });
    });
  });

  test.each(ROUTES)(
    "a file is refused by the %s route while a listed file is missing",
    async (route) => {
      await withLibrary(async ({ add, create, read, unlist }) => {
        const editionId = await create("import", fileOf("louky", ["Louky"]));
        await add("direct", editionId, fileOf("mraky", ["Mraky"]));
        await unlist(editionId, "louky.md");
        const before = await read(editionId);
        expect(
          await add(route, editionId, fileOf("reky", ["Řeky"])),
        ).toMatchObject({
          code: 409,
          response: { code: LIBRARY_EDITION_FILES_INCOMPLETE_CODE },
        });
        expect(await read(editionId)).toEqual(before);
      });
    },
  );

  test("of two files added at once, each is in the book or refused", async () => {
    await withLibrary(async ({ add, create, read }) => {
      const editionId = await create("import", fileOf("louky", ["Louky"]));
      const names = ["Mraky", "Řeky"];
      const answers = await Promise.all(
        names.map(async (name) =>
          v.parse(
            v.union([
              v.object({ parseStatus: v.literal("ready") }),
              v.object({
                code: v.literal(409),
                response: v.object({
                  code: v.literal(LIBRARY_EDITION_CHANGED_CODE),
                }),
              }),
            ]),
            await add("direct", editionId, fileOf(name, [name])),
          ),
        ),
      );
      const { titles } = await read(editionId);
      expect(titles.at(0)).toBe("Louky");
      expect(new Set(titles.slice(1))).toEqual(
        new Set(
          names.filter((_, index) => "parseStatus" in (answers[index] ?? {})),
        ),
      );
    });
  });

  // timeout: every run imports up to three books through the handlers
  test("library sections stay when files are added", async () => {
    const headings = fc.uniqueArray(
      fc.constantFrom("Louky", "Mraky", "§ 1 Tráva", "§ 2 Déšť"),
      { minLength: 1, maxLength: 3 },
    );
    await assertProperty(
      "library sections stay when files are added",
      fc.asyncProperty(
        fc.constantFrom(...ORIGINS),
        headings,
        fc.array(fc.tuple(fc.constantFrom(...ROUTES), headings), {
          minLength: 1,
          maxLength: 2,
        }),
        async (origin, first, additions) => {
          await withLibrary(async ({ add, create, read }) => {
            const editionId = await create(origin, fileOf("0", first));
            const titles = [...first];
            const files = ["0.md"];
            for (const [index, [route, added]] of additions.entries()) {
              const file = fileOf(String(index + 1), added);
              // db-await-in-loop: each file is added to what the last one left
              await add(route, editionId, file);
              titles.push(...added);
              files.push(file.name);
              expect(await read(editionId)).toEqual({ titles, files });
            }
          });
        },
      ),
      { numRuns: 5 },
    );
  }, 120_000);
});

describe("reading the files of a book again", () => {
  test.each(ORIGINS)(
    "a book from the %s form keeps its record, its files and its notes",
    async (origin) => {
      await withLibrary(async (library) => {
        const { add, create, marks, note, read, record } = library;
        const editionId = await create(origin, fileOf("louky", ["Louky"]));
        await add("direct", editionId, fileOf("mraky", ["Mraky"]));
        await note(editionId, "Text Mraky");
        const before = {
          read: await read(editionId),
          record: await record(editionId),
          marks: await marks(editionId),
        };
        expect(await library.readAgain(editionId)).toMatchObject({
          parseStatus: "ready",
          sectionCount: 2,
        });
        expect({
          read: await read(editionId),
          record: await record(editionId),
          marks: await marks(editionId),
        }).toEqual(before);
      });
    },
  );

  test("the text people read stays until the new one is ready", async () => {
    await withLibrary(async (library) => {
      const { create, read } = library;
      const editionId = await create("import", fileOf("louky", ["Louky"]));
      await library.replaceStored("louky.md", fileOf("louky", ["Mraky"]));
      const seen: string[][] = [];
      await library.readAgain(editionId, {
        onStep: async () => {
          seen.push((await read(editionId)).titles.map(String));
        },
      });
      const turn = seen.findIndex(([title]) => title === "Mraky");
      expect(turn).toBeGreaterThan(2);
      expect(seen).toEqual(
        seen.map((_, index) => (index < turn ? ["Louky"] : ["Mraky"])),
      );
    });
  });

  test("a reading without more of the files does not replace the text", async () => {
    await withLibrary(async (library) => {
      const editionId = await library.create(
        "import",
        fileOf("louky", ["Louky"]),
      );
      await library.replaceStored("louky.md", fileOf("louky", ["Mraky"]));
      await library.setMissing(editionId, -1);
      expect(await library.readAgain(editionId)).toMatchObject({
        parseStatus: "incomplete",
      });
      expect((await library.read(editionId)).titles).toEqual(["Louky"]);
      await library.setMissing(editionId, 0);
      expect(await library.readAgain(editionId)).toMatchObject({
        parseStatus: "ready",
      });
      expect((await library.read(editionId)).titles).toEqual(["Mraky"]);
    });
  });

  test("a reading is recorded for the person who started it", async () => {
    await withLibrary(async (library) => {
      const { create, eventsOf } = library;
      const editionId = await create("import", fileOf("louky", ["Louky"]));
      const before = (await eventsOf([editionId])).length;
      await library.readAgain(editionId);
      const events = (await eventsOf([editionId])).slice(before);
      expect(events.length).toBeGreaterThan(0);
      expect(
        new Set(events.map(({ action, userId }) => `${action} ${userId}`)),
      ).toEqual(new Set([`update ${fixture.ids.userA1}`]));
    });
  });

  test("who may add a file may read again, and nobody else", async () => {
    expect(readAgain.config.permissions).toEqual(
      importFiles.config.permissions,
    );
    await withLibrary(async (library) => {
      const { create, read } = library;
      const editionId = await create("import", fileOf("louky", ["Louky"]));
      const before = await read(editionId);
      expect(
        await library.readAgain(editionId, { role: "intern" }),
      ).toMatchObject(LIBRARY_FORBIDDEN);
      expect(
        await library.readAgain(editionId, { organization: "other" }),
      ).toMatchObject({ code: 404 });
      expect(await read(editionId)).toEqual(before);
    });
  });

  test("a file that comes back may lack what it always lacked", async () => {
    await withLibrary(async (library) => {
      const { add, create, forget, leaveOut, read, setMissing } = library;
      const editionId = await create("edition", fileOf("louky", ["Louky"]));
      await add("direct", editionId, fileOf("mraky", ["Mraky"]));
      await leaveOut(editionId, "louky.md");
      await forget(editionId);
      await setMissing(editionId, 1, 1);
      await setMissing(editionId, -1, 2);
      expect(await library.readAgain(editionId)).toMatchObject({
        parseStatus: "ready",
      });
      expect((await read(editionId)).titles).toEqual(["Louky", "Mraky"]);
    });
  });

  test("text that a later file has hidden comes back", async () => {
    await withLibrary(async (library) => {
      const { add, create, forget, leaveOut, read } = library;
      const editionId = await create("edition", fileOf("louky", ["Louky"]));
      await add("direct", editionId, fileOf("mraky", ["Mraky"]));
      await leaveOut(editionId, "louky.md");
      await forget(editionId);
      await library.readAgain(editionId);
      expect(await read(editionId)).toEqual({
        titles: ["Louky", "Mraky"],
        files: ["louky.md", "mraky.md"],
      });
    });
  });

  test("the text stays when a stored file cannot be opened", async () => {
    await withLibrary(async (library) => {
      const { create, read, replaceStored } = library;
      const editionId = await create("import", fileOf("louky", ["Louky"]));
      const before = await read(editionId);
      await replaceStored("louky.md", null);
      expect(await library.readAgain(editionId)).toMatchObject({ code: 500 });
      expect(await read(editionId)).toEqual(before);
    });
  });

  test("a book is read once at a time, until a reading that never ended is old", async () => {
    await withLibrary(async (library) => {
      const { create, read, startReading } = library;
      const editionId = await create("import", fileOf("louky", ["Louky"]));
      const before = await read(editionId);
      await startReading(editionId, 0);
      expect(await library.readAgain(editionId)).toMatchObject({
        code: 409,
        response: { code: LIBRARY_EDITION_BEING_READ_CODE },
      });
      expect(await read(editionId)).toEqual(before);
    });
    await withLibrary(async (library) => {
      const { add, create, startReading } = library;
      const editionId = await create("import", fileOf("louky", ["Louky"]));
      await startReading(editionId, 0);
      await add("direct", editionId, fileOf("mraky", ["Mraky"]));
      expect(await library.readAgain(editionId)).toMatchObject({
        response: { code: LIBRARY_EDITION_BEING_READ_CODE },
      });
    });
    await withLibrary(async (library) => {
      const editionId = await library.create(
        "import",
        fileOf("louky", ["Louky"]),
      );
      await library.startReading(editionId, 2);
      expect(await library.readAgain(editionId)).toMatchObject({
        parseStatus: "ready",
      });
    });
  });

  // timeout: every run imports a book and reads it again through the handlers
  test("library notes are as many after a new reading as before", async () => {
    const TITLES = ["Louky", "Mraky", "Řeky", "Lesy"];
    await assertProperty(
      "library notes are as many after a new reading as before",
      fc.asyncProperty(
        fc.uniqueArray(fc.constantFrom(...TITLES), {
          minLength: 1,
          maxLength: 3,
        }),
        fc.uniqueArray(fc.constantFrom(...TITLES), {
          minLength: 1,
          maxLength: 4,
        }),
        async (headings, headingsNow) => {
          await withLibrary(async (library) => {
            const { create, marks, note, replaceStored } = library;
            const editionId = await create("import", fileOf("kniha", headings));
            for (const heading of headings) {
              // db-await-in-loop: a reader makes the notes one by one
              await note(editionId, `Text ${heading}`);
            }
            await replaceStored("kniha.md", fileOf("kniha", headingsNow));
            await library.readAgain(editionId);
            const after = await marks(editionId);
            expect(after.map(({ quote }) => quote).toSorted()).toEqual(
              headings.map((heading) => `Text ${heading}`).toSorted(),
            );
            expect(
              after
                .filter(({ status }) => status === "placed")
                .map(({ title }) => String(title))
                .toSorted(),
            ).toEqual(
              headings
                .filter((heading) => headingsNow.includes(heading))
                .toSorted(),
            );
          });
        },
      ),
      { numRuns: 5 },
    );
  }, 120_000);
});
