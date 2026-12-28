import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  LIBRARY_EDITION_BEING_READ_CODE,
  LIBRARY_EDITION_CHANGED_CODE,
  LIBRARY_EDITION_FILES_INCOMPLETE_CODE,
} from "@stll/api-contract/library";
import { assertProperty } from "@stll/property-testing";

import readAgain from "@/api/handlers/library/editions/readings/create";
import importFiles from "@/api/handlers/library/imports/create";
import { toSafeId } from "@/api/lib/branded-types";
import { IngestMarkdownError } from "@/api/lib/library/ingest-markdown";
import * as processRevision from "@/api/lib/library/process-revision";
import {
  LIBRARY_BOOK_ORIGINS as ORIGINS,
  LIBRARY_FILE_ROUTES as ROUTES,
  libraryFileOf as fileOf,
  withLibraryFiles,
} from "@/api/tests/helpers/library-files";
import { LIBRARY_FORBIDDEN } from "@/api/tests/helpers/library-rls-actor";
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

const withLibrary = async (run: Parameters<typeof withLibraryFiles>[1]) =>
  await withLibraryFiles(fixture, run);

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

  test("a file waits until a new book has been read, and is then added", async () => {
    await withLibrary(async ({ add, importBook, editionBeingRead, read }) => {
      const readFile = processRevision.ingestLibrarySourceFile;
      const answers: unknown[] = [];
      const reading = spyOn(
        processRevision,
        "ingestLibrarySourceFile",
      ).mockImplementation(async (...file) => {
        if (answers.length === 0) {
          answers.push(null);
          answers[0] = await add(
            "direct",
            await editionBeingRead(),
            fileOf("mraky", ["Mraky"]),
          );
        }
        return await readFile(...file);
      });
      try {
        const { editionId } = v.parse(
          v.object({ editionId: v.string(), parseStatus: v.literal("ready") }),
          await importBook(fileOf("louky", ["Louky"])),
        );
        expect(answers).toMatchObject([
          { code: 409, response: { code: LIBRARY_EDITION_BEING_READ_CODE } },
        ]);
        const book = toSafeId<"libraryEdition">(editionId);
        expect(await read(book)).toEqual({
          titles: ["Louky"],
          files: ["louky.md"],
        });
        await add("direct", book, fileOf("mraky", ["Mraky"]));
        expect((await read(book)).titles).toEqual(["Louky", "Mraky"]);
      } finally {
        reading.mockRestore();
      }
    });
  });

  test("a file that cannot be read is kept with its reason, and the text stays", async () => {
    await withLibrary(async ({ add, create, latest, read }) => {
      const editionId = await create("import", fileOf("louky", ["Louky"]));
      const failure = new IngestMarkdownError({ message: "No document part" });
      const reading = spyOn(
        processRevision,
        "ingestLibrarySourceFile",
      ).mockResolvedValue({
        result: Result.err(failure),
        processorVersion: 1,
        errorCode: "markdown_parse_failed",
      });
      try {
        expect(
          await add("direct", editionId, fileOf("mraky", ["Mraky"])),
        ).toMatchObject({ parseStatus: "failed", parseError: failure.message });
      } finally {
        reading.mockRestore();
      }
      expect(await latest(editionId)).toEqual({
        status: "failed",
        job: "failed",
        attempts: 1,
        errorCode: "markdown_parse_failed",
        files: ["louky.md", "mraky.md"],
      });
      expect((await read(editionId)).titles).toEqual(["Louky"]);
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

  test("a book of several files is being read until the last one is", async () => {
    await withLibrary(async (library) => {
      const answers: Awaited<ReturnType<typeof library.askWhileRead>>[] = [];
      const readFile = processRevision.ingestLibrarySourceFile;
      let asks = false;
      const reading = spyOn(
        processRevision,
        "ingestLibrarySourceFile",
      ).mockImplementation(async (...file) => {
        // A second reading, were it let in, would read the files here too.
        if (!asks) {
          asks = true;
          answers.push(await library.askWhileRead());
          asks = false;
          // Each file takes longer than a reading holds the book in silence.
          await library.letHoursPass(2);
        }
        return await readFile(...file);
      });
      const beingRead = {
        code: 409,
        response: { code: LIBRARY_EDITION_BEING_READ_CODE },
      };
      try {
        const imported = await library.importBook(
          fileOf("louky", ["Louky"]),
          fileOf("mraky", ["Mraky"]),
          fileOf("reky", ["Řeky"]),
        );
        expect(answers).toMatchObject(
          Array.from({ length: 3 }, () => ({
            listed: "processing",
            searched: beingRead,
            readAgain: beingRead,
          })),
        );
        expect(imported).toMatchObject({ partCount: 3, parseStatus: "ready" });
      } finally {
        reading.mockRestore();
      }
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
