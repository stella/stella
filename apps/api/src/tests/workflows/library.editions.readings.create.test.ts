import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { libraryEditions, libraryRevisions } from "@/api/db/schema";
import readAgain from "@/api/handlers/library/editions/readings/create";
import {
  libraryFileOf,
  withLibraryFiles,
} from "@/api/tests/helpers/library-files";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  readAgain,
  "a failed reading keeps the text, and the retry publishes the new one with the notes and the record of the book",
  async (verify, fixture) => {
    await withLibraryFiles(fixture, async (library) => {
      const { testDb } = fixture;
      const editionId = await library.create(
        "import",
        libraryFileOf("louky", ["Louky"]),
      );
      const neighborId = await library.create(
        "import",
        libraryFileOf("lesy", ["Lesy"]),
      );
      await library.note(editionId, "Text Louky");
      const read = async () => {
        const [edition] = await testDb
          .select({ activeRevisionId: libraryEditions.activeRevisionId })
          .from(libraryEditions)
          .where(eq(libraryEditions.id, editionId));
        const events = await library.eventsOf([editionId]);
        return {
          activeRevisionId: edition?.activeRevisionId,
          revisions: await testDb
            .select({
              number: libraryRevisions.revisionNumber,
              parseStatus: libraryRevisions.parseStatus,
              citationStatus: libraryRevisions.citationStatus,
            })
            .from(libraryRevisions)
            .where(eq(libraryRevisions.editionId, editionId))
            .orderBy(libraryRevisions.revisionNumber),
          book: await library.read(editionId),
          marks: await library.marks(editionId),
          record: await library.record(editionId),
          neighbor: await library.read(neighborId),
          events: events.map(({ action, userId }) => ({ action, userId })),
        };
      };

      // A reading that finds less in the files than the text people read.
      await library.replaceStored(
        "louky.md",
        libraryFileOf("louky", ["Louky", "Mraky"]),
      );
      const published = await read();
      await library.setMissing(editionId, -1);
      await library.readAgain(editionId);
      await library.setMissing(editionId, 0);
      const before = await read();
      deepStrictEqual(
        {
          ...before,
          revisions: before.revisions.slice(0, -1),
          events: published.events,
        },
        published,
      );
      deepStrictEqual(before.revisions.at(-1)?.parseStatus, "incomplete");

      const fault = library.store.failNext({
        method: "GET",
        status: 403,
        code: "AccessDenied",
      });
      await verify({
        read,
        before,
        refused: library.readAgainInput(editionId),
        refusal: {
          code: 500,
          response: {
            code: "upstream_unavailable",
            message: "The stored files of this edition could not be opened.",
          },
          fault,
        },
        retry: library.readAgainInput(editionId),
        seededIds: [editionId, neighborId, library.workId],
        createdResponse: {
          idKey: "revisionId",
          expected: (revisionId) => ({
            workId: library.workId,
            editionId,
            revisionId,
            parseStatus: "ready",
            parseError: null,
            sectionCount: 2,
            statedLinks: {
              type: "stored",
              stated: 0,
              found: 0,
              notChecked: 0,
              notFound: 0,
            },
          }),
        },
        created: (revisionId) => ({
          ...before,
          activeRevisionId: revisionId,
          revisions: [
            ...before.revisions,
            { number: 3, parseStatus: "ready", citationStatus: "ready" },
          ],
          book: { titles: ["Louky", "Mraky"], files: ["louky.md"] },
          events: [
            ...before.events,
            // Recorded with its files, asked for, parsed, stored, read for
            // citations and published.
            ...Array.from({ length: 5 }, () => ({
              action: "update",
              userId: fixture.ids.userA1,
            })),
          ],
        }),
      });
    });
  },
);
