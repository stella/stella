import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import type { LibraryContributor } from "@stll/api-contract/library-contributors";
import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";

import { libraryEditions, libraryWorks } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import createLibraryWork from "@/api/handlers/library/create";
import getLibraryEdition from "@/api/handlers/library/editions/get";
import updateLibraryEdition from "@/api/handlers/library/editions/update";
import { createLibraryWorkBodySchema } from "@/api/handlers/library/schemas";
import updateLibraryWork from "@/api/handlers/library/update";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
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

const callerA = () => ({
  safeDb: executeRowsSafeDb(
    createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  ),
  scopedDb: executeRowsScopedDb(
    createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  ),
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
});

const callerB = () => ({
  safeDb: executeRowsSafeDb(
    createSafeDb(testDb, [ids.wsB1], ids.orgB, ids.userB1),
  ),
  scopedDb: executeRowsScopedDb(
    createScopedDb(testDb, [ids.wsB1], ids.orgB, ids.userB1),
  ),
  session: { activeOrganizationId: ids.orgB },
  user: { id: ids.userB1 },
});

const ignoreAudit: AuditRecorder = async () => {};

/** A book as it was stored before people had roles. */
const seedOldBook = async (authors: string[]) => {
  const workId = createSafeId<"libraryWork">();
  const editionId = createSafeId<"libraryEdition">();
  createdWorkIds.push(workId);
  await testDb.insert(libraryWorks).values({
    id: workId,
    organizationId: ids.orgA,
    title: "Smyšlený komentář",
    authors,
    workKind: "commentary",
    createdBy: ids.userA1,
    updatedBy: ids.userA1,
  });
  await testDb.insert(libraryEditions).values({
    id: editionId,
    organizationId: ids.orgA,
    workId,
    editionLabel: "2. vydání",
    publisher: "Smyšlené nakladatelství",
    sourceObjectKey: `${ids.orgA}/library/${editionId}/book.md`,
    scanState: "scanned",
    sourceSha256Hex: "a".repeat(64),
    sourceMime: MARKDOWN_MIME_TYPE,
    sourceFilename: "book.md",
    sourceByteSize: 10,
    createdBy: ids.userA1,
    updatedBy: ids.userA1,
  });
  return { workId, editionId };
};

const storedPeople = async (workId: SafeId<"libraryWork">) =>
  await testDb
    .select({
      authors: libraryWorks.authors,
      contributors: libraryWorks.contributors,
    })
    .from(libraryWorks)
    .where(eq(libraryWorks.id, workId));

const PEOPLE = [
  {
    role: "author",
    name: { type: "person", family: "Smyšlená", given: "Jana" },
  },
  {
    role: "editor",
    name: { type: "organization", name: "Ústav vzorového práva" },
  },
] as const satisfies LibraryContributor[];

type GetEditionContext = Parameters<typeof getLibraryEdition.handler>[0];
type UpdateEditionContext = Parameters<typeof updateLibraryEdition.handler>[0];
type UpdateWorkContext = Parameters<typeof updateLibraryWork.handler>[0];
type CreateWorkContext = Parameters<typeof createLibraryWork.handler>[0];

test("an older book reads as one whole name each and stays as it is stored", async () => {
  const names = ["Smyšlená, J.", "Petr Příkladný"];
  const { workId, editionId } = await seedOldBook(names);
  expect(
    await getLibraryEdition.handler(
      createTestHandlerContext<GetEditionContext>({
        ...callerA(),
        audit: NO_AUDIT,
        params: { editionId },
      }),
    ),
  ).toMatchObject({
    work: {
      authors: names,
      contributors: names.map((name) => ({
        role: "author",
        name: { type: "unsplit", name },
      })),
    },
  });
  expect(await storedPeople(workId)).toEqual([
    { authors: names, contributors: null },
  ]);
});

test("a book is corrected in one step and the rest of it stays", async () => {
  const { workId, editionId } = await seedOldBook(["Smyšlená, J."]);
  const events: unknown[] = [];
  const updated = await updateLibraryEdition.handler(
    createTestHandlerContext<UpdateEditionContext>({
      ...callerA(),
      audit: async (_tx, event) => {
        events.push(event);
      },
      params: { editionId },
      body: { contributors: [...PEOPLE], publicationPlace: "Praha" },
    }),
  );
  expect(updated).toMatchObject({
    work: {
      title: "Smyšlený komentář",
      authors: ["Jana Smyšlená"],
      contributors: PEOPLE,
    },
    edition: {
      editionLabel: "2. vydání",
      publisher: "Smyšlené nakladatelství",
      publicationPlace: "Praha",
    },
  });
  expect(await storedPeople(workId)).toEqual([
    { authors: ["Jana Smyšlená"], contributors: [...PEOPLE] },
  ]);
  expect(events).toMatchObject([
    {
      changes: {
        details: {
          old: { publicationPlace: null },
          new: { publicationPlace: "Praha", contributors: PEOPLE },
        },
      },
    },
  ]);
});

test("another organization cannot correct the book", async () => {
  const { workId, editionId } = await seedOldBook(["Smyšlená, J."]);
  expect(
    await updateLibraryEdition.handler(
      createTestHandlerContext<UpdateEditionContext>({
        ...callerB(),
        audit: NO_AUDIT,
        params: { editionId },
        body: { contributors: [] },
      }),
    ),
  ).toMatchObject({ code: 404 });
  expect(await storedPeople(workId)).toEqual([
    { authors: ["Smyšlená, J."], contributors: null },
  ]);
});

test("plain author names replace the people stated before", async () => {
  const created = await createLibraryWork.handler(
    createTestHandlerContext<CreateWorkContext>({
      ...callerA(),
      audit: ignoreAudit,
      body: {
        title: "Smyšlená učebnice",
        workKind: "textbook",
        contributors: [...PEOPLE],
      },
    }),
  );
  if (!("id" in created)) {
    return panic("The work was not created");
  }
  createdWorkIds.push(created.id);
  expect(created).toMatchObject({
    authors: ["Jana Smyšlená"],
    contributors: PEOPLE,
  });
  await updateLibraryWork.handler(
    createTestHandlerContext<UpdateWorkContext>({
      ...callerA(),
      audit: ignoreAudit,
      params: { workId: created.id },
      body: { authors: ["Petr Příkladný"] },
    }),
  );
  expect(await storedPeople(created.id)).toEqual([
    { authors: ["Petr Příkladný"], contributors: null },
  ]);
});

test("people named twice in one request are refused", () => {
  const book = { title: "Smyšlená učebnice", workKind: "textbook" };
  const accepts = (people: object) =>
    v.is(createLibraryWorkBodySchema, { ...book, ...people });
  expect(accepts({ authors: ["Jana Smyšlená"] })).toBe(true);
  expect(accepts({ contributors: PEOPLE })).toBe(true);
  expect(accepts({ authors: [], contributors: PEOPLE })).toBe(false);
});
