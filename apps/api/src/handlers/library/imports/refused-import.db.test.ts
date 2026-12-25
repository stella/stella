import { Result } from "better-result";
import {
  afterAll,
  beforeAll,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { LIBRARY_EDITION_CHANGED_CODE } from "@stll/api-contract/library";

import {
  auditLogs,
  libraryEditions,
  libraryRevisions,
  librarySections,
  librarySourceFiles,
  pendingUploads,
} from "@/api/db/schema";
import { libraryRoute } from "@/api/handlers/library/routes";
import { toSafeId } from "@/api/lib/branded-types";
import { IngestMarkdownError } from "@/api/lib/library/ingest-markdown";
import * as processRevision from "@/api/lib/library/process-revision";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import { libraryFileOf } from "@/api/tests/helpers/library-files";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import { unique } from "@/api/tests/helpers/sso-identity-provider";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real sign-in, the import routes and PGlite run in-process.
setDefaultTimeout(120_000);
let db: TestDatabase;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

const importedSchema = v.object({
  editionId: v.string(),
  parseStatus: v.literal("ready"),
});

const listedSchema = v.object({
  items: v.array(
    v.object({
      editions: v.array(
        v.object({ reading: v.object({ status: v.string() }) }),
      ),
    }),
  ),
});

type FileReading = Awaited<
  ReturnType<typeof processRevision.ingestLibrarySourceFile>
>;

/** How the reading of the slower file ends. */
const READINGS: [string, (read: FileReading) => FileReading][] = [
  ["whole", (read) => read],
  [
    "in part",
    (read) => ({
      ...read,
      result: read.result.map((book) => ({
        ...book,
        completenessManifest: { ...book.completenessManifest, truncated: true },
      })),
    }),
  ],
  [
    "not at all",
    (read) => ({
      ...read,
      result: Result.err(
        new IngestMarkdownError({ message: "No document part" }),
      ),
    }),
  ],
];

test.each(READINGS)(
  "an import read %s after another was added stores nothing, and its file can be sent again",
  async (_, end) => {
    const person = await createHumanSession({
      email: `library-import-${unique()}@example.test`,
      orgName: `Library ${unique()}`,
      orgSlugPrefix: "library-import",
    });
    const organizationId = toSafeId<"organization">(person.organizationId);
    const store = startFakeS3();
    try {
      await using api = serveRoutesForTest(libraryRoute);
      const send = async (manifest: object, name: string) => {
        const body = new FormData();
        body.append("files", libraryFileOf(name, [name]));
        body.append(
          "manifestJson",
          JSON.stringify({
            ...manifest,
            parts: [
              { fileIndex: 0, logicalPartId: "part-001", partLabel: name },
            ],
          }),
        );
        return await api.fetch(
          new Request("http://localhost/library/imports/commit", {
            method: "POST",
            headers: {
              cookie: person.cookieHeader,
              origin: "http://localhost:3000",
            },
            body,
          }),
        );
      };
      const accepted = async (response: Response) => {
        expect(response.status, await response.clone().text()).toBe(200);
        return v.parse(importedSchema, await response.json());
      };
      const listed = async () => {
        const response = await api.fetch(
          new Request("http://localhost/library/works", {
            headers: { cookie: person.cookieHeader },
          }),
        );
        return v
          .parse(listedSchema, await response.json())
          .items.flatMap(({ editions }) =>
            editions.map(({ reading }) => reading.status),
          );
      };
      const read = async () => {
        const [edition] = await db
          .select({ activeRevisionId: libraryEditions.activeRevisionId })
          .from(libraryEditions)
          .where(eq(libraryEditions.organizationId, organizationId));
        const events = await db
          .select({ changes: auditLogs.changes })
          .from(auditLogs)
          .where(eq(auditLogs.organizationId, organizationId));
        return {
          listed: await listed(),
          titles: (
            await db
              .select({
                title: librarySections.title,
                revisionId: librarySections.revisionId,
              })
              .from(librarySections)
              .where(eq(librarySections.organizationId, organizationId))
              .orderBy(librarySections.sectionIndex)
          )
            .filter(
              ({ revisionId }) => revisionId === edition?.activeRevisionId,
            )
            .map(({ title }) => title),
          revisions: (
            await db
              .select({
                number: libraryRevisions.revisionNumber,
                status: libraryRevisions.parseStatus,
              })
              .from(libraryRevisions)
              .where(eq(libraryRevisions.organizationId, organizationId))
          ).toSorted((a, b) => a.number - b.number),
          files: (
            await db
              .select({ name: librarySourceFiles.filename })
              .from(librarySourceFiles)
              .where(eq(librarySourceFiles.organizationId, organizationId))
          )
            .map(({ name }) => name)
            .toSorted(),
          imports: events.filter(
            ({ changes }) => changes !== null && "imported" in changes,
          ).length,
          objects: store.objects.size,
          waitingObjects: (
            await db
              .select({ id: pendingUploads.id })
              .from(pendingUploads)
              .where(eq(pendingUploads.organizationId, organizationId))
          ).length,
        };
      };

      const { editionId } = await accepted(
        await send({ mode: "new_work", title: "Krajina" }, "Louky"),
      );
      const add = async (name: string) =>
        await send({ mode: "append_parts", editionId }, name);

      // While the first file is read, a second one is added to the same book.
      const readFile = processRevision.ingestLibrarySourceFile;
      const others: Response[] = [];
      let isFirst = true;
      const reading = spyOn(
        processRevision,
        "ingestLibrarySourceFile",
      ).mockImplementation(async (...file) => {
        if (isFirst) {
          isFirst = false;
          others.push(await add("Mraky"));
          return end(await readFile(...file));
        }
        return await readFile(...file);
      });
      let refused: Response;
      try {
        refused = await add("Reky");
      } finally {
        reading.mockRestore();
      }
      for (const other of others) {
        // db-await-in-loop: one answer is held
        await accepted(other);
      }
      expect(others).toHaveLength(1);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: LIBRARY_EDITION_CHANGED_CODE,
      });
      expect(await read()).toEqual({
        listed: ["ready"],
        titles: ["Louky", "Mraky"],
        revisions: [
          { number: 1, status: "ready" },
          { number: 2, status: "ready" },
        ],
        files: ["Louky.md", "Mraky.md"],
        imports: 2,
        objects: 2,
        waitingObjects: 0,
      });

      await accepted(await add("Reky"));
      expect((await read()).titles.map(String)).toEqual([
        "Louky",
        "Mraky",
        "Reky",
      ]);
    } finally {
      store.stop();
    }
  },
);
