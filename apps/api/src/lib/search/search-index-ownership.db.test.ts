import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { organization } from "@/api/db/auth-schema";
import {
  entities,
  searchProjectionRepairQueue,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  SEARCH_INDEX_OWNER,
  searchIndexOwnerForFields,
} from "@/api/lib/search/process-extraction";
import type { SearchIndexOwner } from "@/api/lib/search/process-extraction";
import {
  drainSearchProjectionRepairQueue,
  enqueueEntitySearchRepairs,
} from "@/api/lib/search/projection-repair-queue";
import type {
  SearchProjectionRepairClaim,
  SearchProjectionRepairDeps,
  SearchProjectionRepairResult,
} from "@/api/lib/search/projection-repair-queue";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

setDefaultTimeout(120_000);

// Copying entities into a new matter has to leave every copy reachable by
// name immediately. Durable extraction owns only document content; every copy
// carries a dirty mark committed with the copy itself. The projection writer
// is idempotent and source-fenced, so the name repair and extraction may race.

const ORGANIZATION_ID = "org-search-index-ownership";
const SEED_AT = new Date("2026-01-01T00:00:00.000Z");
const SHA256_HEX = "a".repeat(64);

const uuid = (suffix: number): string =>
  `00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;

const workspaceId = toSafeId<"workspace">(uuid(1));
const entityId = (suffix: number): SafeId<"entity"> =>
  toSafeId<"entity">(uuid(suffix));

const fileContent = ({
  mimeType,
  pdfFileId = null,
}: {
  mimeType: string;
  pdfFileId?: string | null;
}): FieldContent => ({
  version: 1,
  type: "file",
  id: uuid(900),
  fileName: `source.${mimeType.split("/").at(-1) ?? "bin"}`,
  mimeType,
  sizeBytes: 1024,
  encrypted: false,
  sha256Hex: SHA256_HEX,
  pdfFileId,
});

const textContent = (value: string): FieldContent => ({
  version: 1,
  type: "text",
  value,
});

/**
 * The copies one matter duplication writes: the field arrays are the ones
 * the handler inserts, in the order it inserts them.
 */
const duplicatedCopies = [
  {
    entityId: entityId(10),
    fields: [{ content: fileContent({ mimeType: DOCX_MIME_TYPE }) }],
    label: "a copied document a run will extract",
  },
  {
    entityId: entityId(11),
    // Awaiting a PDF derivative that the copy has no run for yet: nothing
    // else will index it, so the mark has to.
    fields: [{ content: fileContent({ mimeType: "image/png" }) }],
    label: "a copied image with no text layer yet",
  },
  {
    entityId: entityId(12),
    fields: [{ content: textContent("Kickoff call with the client") }],
    label: "a copied task",
  },
  {
    entityId: entityId(13),
    fields: [],
    label: "a copied folder",
  },
] as const;

const copiesOwnedBy = (owner: SearchIndexOwner): SafeId<"entity">[] =>
  duplicatedCopies
    .filter((copy) => searchIndexOwnerForFields(copy.fields) === owner)
    .map((copy) => copy.entityId);

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const queuedSourceIds = async () =>
  (
    await db
      .select({ sourceId: searchProjectionRepairQueue.sourceId })
      .from(searchProjectionRepairQueue)
      .orderBy(searchProjectionRepairQueue.sourceId)
  ).map(({ sourceId }) => sourceId);

const recordingRepairDeps = (
  repaired: string[],
): SearchProjectionRepairDeps => {
  const record = async ({
    sourceId,
  }: SearchProjectionRepairClaim): Promise<SearchProjectionRepairResult> => {
    repaired.push(sourceId);
    return "repaired";
  };
  return {
    db: asTestRaw<SearchProjectionRepairDeps["db"]>(db),
    repair: {
      "chat-thread": record,
      contact: record,
      entity: record,
      workspace: record,
    },
  };
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
}, 300_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await db.execute(
    sql.raw(
      'TRUNCATE TABLE "organization", "search_projection_repair_queue" CASCADE',
    ),
  );
  await db.insert(organization).values({
    createdAt: SEED_AT,
    id: ORGANIZATION_ID,
    name: "Search index ownership",
    slug: ORGANIZATION_ID,
  });
  await db.insert(workspaces).values({
    createdAt: SEED_AT,
    id: workspaceId,
    lastActivityAt: SEED_AT,
    name: "Duplicated matter",
    organizationId: toSafeId<"organization">(ORGANIZATION_ID),
    reference: "2026-0001",
  });
  await db.insert(entities).values(
    duplicatedCopies.map((copy) => ({
      createdAt: SEED_AT,
      id: copy.entityId,
      name: copy.label,
      updatedAt: SEED_AT,
      workspaceId,
    })),
  );
});

test("every copy is owned exactly once, by extraction or by a mark", () => {
  const owned = {
    [SEARCH_INDEX_OWNER.durableExtraction]: copiesOwnedBy(
      SEARCH_INDEX_OWNER.durableExtraction,
    ),
    [SEARCH_INDEX_OWNER.searchMark]: copiesOwnedBy(
      SEARCH_INDEX_OWNER.searchMark,
    ),
  };

  // Both directions: no copy is left unowned, none is claimed twice, and
  // neither owner is exercised by an empty fixture.
  expect(
    [
      ...owned[SEARCH_INDEX_OWNER.durableExtraction],
      ...owned[SEARCH_INDEX_OWNER.searchMark],
    ].toSorted(),
  ).toEqual(duplicatedCopies.map((copy) => copy.entityId).toSorted());
  expect(owned[SEARCH_INDEX_OWNER.durableExtraction]).toEqual([entityId(10)]);
  expect(owned[SEARCH_INDEX_OWNER.searchMark]).toEqual([
    entityId(11),
    entityId(12),
    entityId(13),
  ]);
});

test("every copy's mark shares the fate of the duplicate transaction", async () => {
  const marked = duplicatedCopies.map((copy) => copy.entityId);

  // bun-types declares `.rejects.toThrow` as void, so awaiting it trips
  // type-aware lint; capture the rejection explicitly instead.
  const rejection: unknown = await Promise.allSettled([
    db.transaction(async (tx) => {
      await enqueueEntitySearchRepairs(testTransaction(tx), marked);
      throw new Error("duplicate failed after the copies were written");
    }),
  ]).then(([settlement]): unknown =>
    settlement.status === "fulfilled" ? null : settlement.reason,
  );

  expect(rejection).toBeInstanceOf(Error);
  expect(await queuedSourceIds()).toEqual([]);

  await db.transaction(async (tx) => {
    await enqueueEntitySearchRepairs(testTransaction(tx), marked);
  });

  expect(await queuedSourceIds()).toEqual([...marked].toSorted());
});

test("a drain rebuilds every copy once, including extraction-owned content", async () => {
  const marked = duplicatedCopies.map((copy) => copy.entityId);
  await transactionScopedDb(db)(
    async (tx) => await enqueueEntitySearchRepairs(tx, marked),
  );

  const repaired: string[] = [];
  const outcome = await drainSearchProjectionRepairQueue({
    deps: recordingRepairDeps(repaired),
  });

  expect(outcome).toEqual({ failed: 0, repaired: marked.length });
  expect([...repaired].toSorted()).toEqual([...marked].toSorted());
  expect(repaired).toContain(entityId(10));

  // A second drain finds nothing: one repair per copy, not one per pass.
  expect(await queuedSourceIds()).toEqual([]);
  expect(
    await drainSearchProjectionRepairQueue({
      deps: recordingRepairDeps(repaired),
    }),
  ).toEqual({ failed: 0, repaired: 0 });
  expect(repaired).toHaveLength(marked.length);
});
