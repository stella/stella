import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import {
  entities,
  entityVersions,
  fields,
  properties,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent, PropertyContent } from "@/api/db/schema-validators";
import { createSafeDb } from "@/api/db/scoped";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { executeRowsSafeDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import readGroupCounts from "./read-group-counts";
import readKanbanGroup from "./read-kanban-group";

const ids = createTestIds();
const matterId = createSafeId<"workspace">();
const PHASE = createSafeId<"property">();
const TAGS = createSafeId<"property">();
const COURT = createSafeId<"property">();
const NOTE = createSafeId<"property">();
/** A choice like the others, but in another matter the caller can open. */
const ELSEWHERE = createSafeId<"property">();
const OPTIONS = ["alpha", "beta"];

let database: TestDatabase;

const select = (type: "single-select" | "multi-select"): PropertyContent => ({
  version: 1,
  type,
  options: OPTIONS.map((value) => ({ value, color: "blue" })),
  fallback: null,
});

const phase = (value: string): FieldContent => ({
  version: 1,
  type: "single-select",
  value,
});
const tags = (value: string[]): FieldContent => ({
  version: 1,
  type: "multi-select",
  value,
});

type Row = Pick<
  typeof entities.$inferInsert,
  "kind" | "listItemType" | "name" | "status"
> & { cells?: [SafeId<"property">, FieldContent][] };

const addRow = async ({ cells = [], ...row }: Row) => {
  const entityId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  await database
    .insert(entities)
    .values({ id: entityId, workspaceId: matterId, ...row });
  await database
    .insert(entityVersions)
    .values({ id: versionId, workspaceId: matterId, entityId });
  await database
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, entityId));
  for (const [propertyId, content] of cells) {
    await database.insert(fields).values({
      id: createSafeId<"field">(),
      workspaceId: matterId,
      entityVersionId: versionId,
      propertyId,
      content,
    });
  }
};

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
  await database.insert(workspaces).values({
    id: matterId,
    organizationId: ids.orgA,
    name: "Grouped matter",
    reference: matterId,
  });
  await database.insert(properties).values(
    [
      { id: PHASE, name: "Phase", content: select("single-select") },
      { id: TAGS, name: "Tags", content: select("multi-select") },
      { id: COURT, name: "Court", content: select("single-select") },
      {
        id: ELSEWHERE,
        name: "Phase",
        content: select("single-select"),
        workspaceId: ids.wsA1,
      },
      {
        id: NOTE,
        name: "Note",
        content: { version: 1, type: "text" } satisfies PropertyContent,
      },
    ].map((property) => ({
      workspaceId: matterId,
      ...property,
      tool: { version: 1 as const, type: "manual-input" as const },
      status: "fresh" as const,
    })),
  );
  const rows: Row[] = [
    {
      kind: "document",
      name: "Both tags",
      cells: [
        [PHASE, phase("alpha")],
        [TAGS, tags(["alpha", "beta"])],
      ],
    },
    {
      kind: "document",
      name: "One tag",
      cells: [
        [PHASE, phase("alpha")],
        [TAGS, tags(["beta"])],
      ],
    },
    {
      kind: "document",
      name: "An option taken away since",
      cells: [
        [PHASE, phase("gone")],
        [TAGS, tags(["gone"])],
      ],
    },
    { kind: "document", name: "Emptied", cells: [[TAGS, tags([])]] },
    { kind: "document", name: "Never filled in" },
    // Neither is a row of the document table, whatever its cells say.
    { kind: "folder", name: "Folder", cells: [[PHASE, phase("alpha")]] },
    { kind: "task", name: "Open", status: "open" },
    { kind: "task", name: "Open deadline", status: "open" },
    { kind: "task", name: "Without a status" },
    { kind: "task", name: "Unknown status", status: "parked" },
    // An entry of a legal list, kept for reference: nothing to do about it.
    { kind: "task", name: "Fact", status: "open", listItemType: "fact" },
  ];
  for (const row of rows) {
    // Every document has a court, so nothing is left without one.
    await addRow(
      row.kind === "document"
        ? { ...row, cells: [...(row.cells ?? []), [COURT, phase("beta")]] }
        : row,
    );
  }
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

const caller = () => ({
  audit: NO_AUDIT,
  safeDb: executeRowsSafeDb(
    createSafeDb(database, [matterId, ids.wsA1], ids.orgA, ids.userA1),
  ),
  scopedDb: NO_DB,
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
  workspaceId: matterId,
});

const countsBy = async (groupByPropertyId: string) =>
  await readGroupCounts.handler(
    createTestHandlerContext<Parameters<typeof readGroupCounts.handler>[0]>({
      ...caller(),
      body: { groupByPropertyId, filters: [] },
    }),
  );

type ShownOptions = {
  groupByPropertyId: string;
  groupValue: string | null;
  /** What the table leaves out; the task board leaves out nothing. */
  excludedKinds: string[];
};

/** The names a group shows, read a page of one at a time. */
const shownIn = async (group: ShownOptions) => {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await readKanbanGroup.handler(
      createTestHandlerContext<Parameters<typeof readKanbanGroup.handler>[0]>({
        ...caller(),
        body: { ...group, cursor, limit: 1, optionValues: OPTIONS },
      }),
    );
    if (!("items" in page)) {
      return panic("Reading the group failed", { cause: page });
    }
    expect(page.limit).toBe(1);
    expect(page.items).toHaveLength(1);
    names.push(...page.items.map(({ name }) => name ?? "(no name)"));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return names.toSorted();
};

const NOT_IN_TABLE = ["folder", "task"];
const DOCUMENTS = [
  "An option taken away since",
  "Both tags",
  "Emptied",
  "Never filled in",
  "One tag",
];

test.each<[string, string, string[], Map<string | null, string[]>]>([
  [
    "a choice",
    PHASE,
    NOT_IN_TABLE,
    new Map([
      ["alpha", ["Both tags", "One tag"]],
      [null, ["An option taken away since", "Emptied", "Never filled in"]],
    ]),
  ],
  [
    "several choices",
    TAGS,
    NOT_IN_TABLE,
    new Map([
      ["alpha", ["Both tags"]],
      ["beta", ["Both tags", "One tag"]],
      [null, ["An option taken away since", "Emptied", "Never filled in"]],
    ]),
  ],
  [
    "the task status",
    "_status",
    [],
    new Map([
      ["open", ["Open", "Open deadline"]],
      [null, ["Unknown status", "Without a status"]],
    ]),
  ],
  ["the kind", "_kind", NOT_IN_TABLE, new Map([["document", DOCUMENTS]])],
  [
    "a choice made for every row",
    COURT,
    NOT_IN_TABLE,
    new Map([["beta", DOCUMENTS]]),
  ],
])(
  "grouped by %s, each heading counts the rows its group shows",
  async (_label, groupByPropertyId, excludedKinds, groups) => {
    for (const [groupValue, names] of groups) {
      expect(
        await shownIn({ groupByPropertyId, groupValue, excludedKinds }),
      ).toEqual(names);
    }

    const answer = await countsBy(groupByPropertyId);
    if (!("counts" in answer)) {
      panic("Counting the groups failed", { cause: answer });
    }
    expect(
      new Map(answer.counts.map(({ value, count }) => [value, count])),
    ).toEqual(
      new Map([...groups].map(([value, names]) => [value, names.length])),
    );
  },
);

test("rows are not grouped by free text or by a column of another matter", async () => {
  for (const propertyId of [NOTE, ELSEWHERE]) {
    const answer: unknown = await countsBy(propertyId);
    expect(answer).toEqual({
      code: 400,
      response: {
        message: "Group counts are only supported for select properties",
      },
    });
  }
});
