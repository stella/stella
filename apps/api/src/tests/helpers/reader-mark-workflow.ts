import { panic } from "better-result";
import * as v from "valibot";

import { legalReaderAnnotations } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import listMarks from "@/api/handlers/legal-reader/annotations/list";
import listSectionMarks from "@/api/handlers/library/editions/annotations/list";
import type { AUDIT_ACTION } from "@/api/lib/audit-log";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { seedLibraryBook } from "@/api/tests/helpers/library-book";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";
import { shownBy } from "@/api/tests/helpers/rls-actors";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";

type Actors = Awaited<ReturnType<typeof rlsActors>>;
type Reader = "lawyer" | "owner";
type Action = typeof AUDIT_ACTION.CREATE | typeof AUDIT_ACTION.UPDATE;

const shownMarks = v.object({
  items: v.array(
    v.object({
      id: v.string(),
      mine: v.boolean(),
      kind: v.string(),
      visibility: v.string(),
      body: v.nullable(v.string()),
      quote: v.string(),
    }),
  ),
});

/** The words a comment sits on, as a reader sends them. */
export const SPAN = {
  blockAnchorId: "p1",
  startOffset: 0,
  endOffset: 6,
  quote: "Notice",
  quotePrefix: "",
  quoteSuffix: " period",
};

type StoredMark = {
  by: Reader;
  body: string;
  visibility: "private" | "shared";
};

/** Comments of two colleagues on one document, as each of them sees them. */
const marksOn = (
  { people, testDb }: Actors,
  target: Pick<
    typeof legalReaderAnnotations.$inferInsert,
    "libraryRevisionId" | "librarySectionId" | "targetId" | "targetType"
  >,
  list: (by: Reader) => Promise<v.InferOutput<typeof shownMarks>>,
) => ({
  comment: async ({ by, body, visibility }: StoredMark) => {
    const id = createSafeId<"legalReaderAnnotation">();
    const { organizationId, userId } = people[by];
    await testDb.insert(legalReaderAnnotations).values({
      ...SPAN,
      ...target,
      id,
      organizationId,
      userId,
      kind: "comment",
      visibility,
      body,
    });
    return id;
  },
  seenBy: async (by: Reader) => new Set((await list(by)).items),
  shown: (
    id: string,
    { by, body, visibility }: StoredMark,
    reader: Reader,
  ) => ({
    id,
    mine: by === reader,
    kind: "comment",
    visibility,
    body,
    quote: SPAN.quote,
  }),
});

/** Comments on one statute. */
export const statuteMarks = (actors: Actors) => {
  const { people, request } = actors;
  const targetId = Bun.randomUUIDv7();
  return {
    ...marksOn(
      actors,
      { targetId, targetType: "statute" },
      async (by) =>
        await shownBy(
          listMarks,
          shownMarks,
          request(listMarks, {
            by,
            method: "GET",
            route: "/v1/reader/annotations",
            query: { targetId, targetType: "statute" },
          }),
        ),
    ),
    target: { targetId, targetType: "statute" as const },
    recorded: (action: Action, id: string) => ({
      userId: people.lawyer.userId,
      action,
      resourceType: AUDIT_RESOURCE_TYPE.STATUTE_ANNOTATION,
      resourceId: id,
    }),
  };
};

const firstOf = <T>(rows: readonly T[]): T =>
  rows.at(0) ?? panic("Expected a seeded row");

/** Comments on the first of two sections of a book the first firm holds. */
export const bookMarks = async (actors: Actors) => {
  const { people, request, testDb } = actors;
  const { organizationId, userId } = people.owner;
  const sections = [
    { title: "Notice", plainText: "Notice period" },
    { title: "Rent", plainText: "Rent is due" },
  ];
  const book = async (title: string) =>
    await seedLibraryBook({
      organizationId,
      userId,
      scopedDb: driverScopedDb(
        createScopedDb(testDb, [], organizationId, userId),
      ),
      title,
      revisions: [sections],
    });
  const { editionId, revisionIds, sectionIds } = await book("Leases");
  const other = await book("Sales");
  const params = { editionId, sectionId: firstOf(firstOf(sectionIds)) };
  return {
    ...marksOn(
      actors,
      {
        targetId: editionId,
        targetType: "library-edition",
        libraryRevisionId: firstOf(revisionIds),
        librarySectionId: params.sectionId,
      },
      async (by) =>
        await shownBy(
          listSectionMarks,
          shownMarks,
          request(listSectionMarks, {
            by,
            method: "GET",
            route:
              "/v1/library/editions/:editionId/sections/:sectionId/annotations",
            params,
            query: {},
          }),
        ),
    ),
    params,
    otherEditionId: other.editionId,
    recorded: (action: Action) => ({
      userId: people.lawyer.userId,
      action,
      resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
      resourceId: editionId,
    }),
  };
};
