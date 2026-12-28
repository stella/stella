/**
 * Changing a matter's stored column: what a rename must leave alone, which
 * column says what type a document is, and how many inputs a column may read.
 */

import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";
import type * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db";
import { auditLogs, properties, propertyDependencies } from "@/api/db/schema";
import type { PropertyContent, PropertyTool } from "@/api/db/schema-validators";
import { createSafeDb } from "@/api/db/scoped";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { DOCUMENT_TYPE_CLASSIFIER_ROLE } from "@/api/lib/properties/create-schema";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import updateProperty from "./update";

const TEXT = { version: 1, type: "text" } satisfies PropertyContent;
const MANUAL = { version: 1, type: "manual-input" } satisfies PropertyTool;
const DOCUMENT_TYPES = {
  version: 1,
  type: "single-select",
  options: [{ value: "NDA", color: "blue" }],
  fallback: null,
} satisfies PropertyContent;
const CLASSIFY = {
  version: 1,
  type: "ai-model",
  prompt: "classify",
} satisfies PropertyTool;

let database: TestDatabase;
let ids: TestIds;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

/** One column of the matter, which also has one file column to read. */
const seedColumn = async (
  column: Partial<typeof properties.$inferInsert> = {},
) => {
  const id = createSafeId<"property">();
  await database.insert(properties).values({
    id,
    workspaceId: ids.wsA1,
    name: "Column",
    content: TEXT,
    tool: MANUAL,
    status: "fresh",
    ...column,
  });
  return id;
};

const storedColumn = async (id: SafeId<"property">) => {
  const rows = await database
    .select()
    .from(properties)
    .where(eq(properties.id, id));
  return rows.at(0) ?? panic("The column is stored");
};

const storedInputs = async (id: SafeId<"property">) =>
  await database
    .select({
      dependsOnPropertyId: propertyDependencies.dependsOnPropertyId,
      condition: propertyDependencies.condition,
    })
    .from(propertyDependencies)
    .where(eq(propertyDependencies.propertyId, id));

const recordedChanges = async (id: SafeId<"property">) =>
  await database
    .select({ changes: auditLogs.changes })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.resourceId, id),
        eq(auditLogs.action, AUDIT_ACTION.UPDATE),
      ),
    );

type Body = Omit<
  v.InferOutput<typeof updateProperty.config.body>,
  "expectedUpdatedAt"
>;

const update = async (propertyId: SafeId<"property">, body: Body) => {
  const { updatedAt } = await storedColumn(propertyId);
  const answer: unknown = await updateProperty.handler(
    createTestHandlerContext<Parameters<typeof updateProperty.handler>[0]>({
      audit: createAuditRecorder({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
        request: new Request("https://api.example.test/v1/properties"),
        server: null,
      }),
      body: { ...body, expectedUpdatedAt: updatedAt.toISOString() },
      params: { workspaceId: ids.wsA1, propertyId },
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(database, [ids.wsA1], ids.orgA, ids.userA1),
      ),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId: ids.wsA1,
    }),
  );
  return answer;
};

test("a default answer must be one of the options", async () => {
  const id = await seedColumn();
  const { changes, result } = await changedRows(database, {
    act: async () =>
      await update(id, {
        name: "Decision",
        content: { ...DOCUMENT_TYPES, fallback: "Lease" },
        tool: MANUAL,
      }),
  });
  expect(result).toEqual({
    code: 400,
    response: { message: "Fallback must match one of the supplied options" },
  });
  expect(changes).toEqual({});
});

test("renaming a playbook's typed column keeps the condition it is shown under", async () => {
  const classifier = await seedColumn({ content: DOCUMENT_TYPES });
  const id = await seedColumn({ playbookSourceId: Bun.randomUUIDv7() });
  const gate = {
    dependsOnPropertyId: classifier,
    condition: {
      type: "compare" as const,
      left: { type: "property" as const, propertyId: classifier },
      op: "eq" as const,
      right: { type: "literal" as const, value: "NDA" },
    },
  };
  await database
    .insert(propertyDependencies)
    .values({ ...gate, workspaceId: ids.wsA1, propertyId: id });

  expect(
    await update(id, { name: "New name", content: TEXT, tool: MANUAL }),
  ).toEqual({});

  expect(await storedColumn(id)).toMatchObject({
    name: "New name",
    content: TEXT,
    status: "fresh",
  });
  expect(await storedInputs(id)).toEqual([gate]);
  expect(await recordedChanges(id)).toMatchObject([
    {
      changes: {
        name: { old: "Column", new: "New name" },
        dependencies: { old: [gate], new: [gate] },
      },
    },
  ]);
});

test.each(["fresh", "stale"] as const)(
  "saving a %s AI column as it is changes nothing, its unnamed input included",
  async (status) => {
    const id = await seedColumn({
      name: "Summary",
      kinds: ["document"],
      status,
      tool: { ...CLASSIFY, prompt: "Summarize\n" },
    });
    await database.insert(propertyDependencies).values({
      workspaceId: ids.wsA1,
      propertyId: id,
      dependsOnPropertyId: ids.filePropertyA1,
    });

    const { changes, result } = await changedRows(database, {
      act: async () =>
        await update(id, {
          name: "Summary",
          content: TEXT,
          tool: { ...CLASSIFY, prompt: "Summarize", dependencies: [] },
        }),
    });
    expect(result).toEqual({});
    expect(changes).toEqual({});
  },
);

describe("one column says what type a document is", () => {
  const AI_COLUMN = { content: DOCUMENT_TYPES, tool: CLASSIFY };
  type SeededColumn = Partial<typeof properties.$inferInsert>;
  const NAMED = {
    ...AI_COLUMN,
    name: "Document Type",
  } satisfies SeededColumn;
  const MARKED = {
    ...AI_COLUMN,
    name: "Type de document",
    role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
  } satisfies SeededColumn;
  const asSaved = (name: string, prompt = CLASSIFY.prompt): Body => ({
    name,
    content: DOCUMENT_TYPES,
    tool: { ...CLASSIFY, prompt, dependencies: [] },
  });

  test.each([
    { what: "is marked under any name", other: MARKED },
    { what: "is only named so", other: NAMED },
  ])("a second one is refused when the first $what", async ({ other }) => {
    await seedColumn(other);
    const id = await seedColumn();
    const { changes, result } = await changedRows(database, {
      act: async () => await update(id, asSaved("Document Type")),
    });
    expect(result).toEqual({
      code: 422,
      response: { message: "Document type classifier already exists" },
    });
    expect(changes).toEqual({});
  });

  test.each([
    {
      change: "a marked column turned into plain text loses the mark",
      column: MARKED,
      others: [],
      next: { name: MARKED.name, content: TEXT, tool: MANUAL },
      role: null,
    },
    {
      change: "the only column named so is marked when it is renamed",
      column: NAMED,
      others: [],
      next: asSaved("Type de document"),
      role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
    },
    {
      change: "a column named so beside the marked one is renamed unmarked",
      column: NAMED,
      others: [MARKED],
      next: asSaved("Older type"),
      role: null,
    },
    {
      change: "one of two columns named so is renamed unmarked",
      column: NAMED,
      others: [NAMED],
      next: asSaved("Older type"),
      role: null,
    },
    {
      change:
        "the marked column is edited beside one named so and stays marked",
      column: MARKED,
      others: [NAMED],
      next: asSaved(MARKED.name, "updated classifier"),
      role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
    },
  ])("$change", async ({ column, next, others, role }) => {
    const id = await seedColumn(column);
    const beside = await Promise.all(
      others.map(async (other) => {
        const otherId = await seedColumn(other);
        return await storedColumn(otherId);
      }),
    );

    expect(await update(id, next)).toEqual({});

    expect(await storedColumn(id)).toMatchObject({
      name: next.name,
      role,
      // A prompt is stored as Markdown, which ends its line.
      tool:
        next.tool.type === "ai-model"
          ? { type: next.tool.type, prompt: `${next.tool.prompt}\n` }
          : { type: next.tool.type },
    });
    for (const other of beside) {
      expect(await storedColumn(other.id)).toEqual(other);
    }
  });
});

test("a list of inputs stored past the cap may stay as long, but not grow", async () => {
  const cap = LIMITS.propertyDependenciesPerProperty;
  const inputs = await Promise.all(
    Array.from({ length: cap + 3 }, async () => ({
      dependsOnPropertyId: await seedColumn(),
      condition: null,
    })),
  );
  const [added, ...stored] = inputs;
  const id = await seedColumn({ name: "Summary", tool: CLASSIFY });
  await database.insert(propertyDependencies).values(
    stored.map((input) => ({
      ...input,
      workspaceId: ids.wsA1,
      propertyId: id,
    })),
  );
  const saveWith = async (dependencies: typeof inputs) =>
    await update(id, {
      name: "Summary of all inputs",
      content: TEXT,
      tool: { ...CLASSIFY, dependencies },
    });

  const { changes, result } = await changedRows(database, {
    act: async () =>
      await saveWith([...stored, added ?? panic("Another input is stored")]),
  });
  expect(result).toEqual({
    code: 422,
    response: { message: "Too many dependencies" },
  });
  expect(changes).toEqual({});

  expect(await saveWith(stored)).toEqual({});
  expect(await storedColumn(id)).toMatchObject({
    name: "Summary of all inputs",
  });
  expect(new Set(await storedInputs(id))).toEqual(new Set(stored));
});
