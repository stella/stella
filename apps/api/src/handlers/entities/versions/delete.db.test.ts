import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { eq, inArray, is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import * as schema from "@/api/db/schema";
import {
  desktopEditSessions,
  documentProcessingRuns,
  entities,
  entityVersions,
  extractedContent,
  fields,
  folioCollabRooms,
  legalHolds,
  pdfSigningSessions,
  properties,
  searchDocuments,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  readVersionDesktopEditTarget,
  readVersionDocxTarget,
} from "@/api/lib/entity-versions/desktop-edit-session-utils";
import { nextEntityVersionNumber } from "@/api/lib/entity-versions/version-utils";
import * as extraction from "@/api/lib/search/process-extraction";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTransactionJournal,
  JOURNAL,
} from "@/api/tests/helpers/transaction-journal";
import {
  getTestDb,
  releaseTestDb,
  withQueryLogger,
} from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { deleteEntityVersionHandler } from "./delete";
import restoreVersion from "./restore";

// A document version is legal evidence. Deleting one withdraws it: nobody can
// read it any more, but its row and its files stay.

const SEEDED_AT = new Date("2026-03-04T00:00:00.000Z");

/** The journal entry of a document being sent to be read again. */
const EXTRACTION = "extraction";

let db: TestDatabase;
const orgIds: SafeId<"organization">[] = [];
const userIds: SafeId<"user">[] = [];
const storages: FakeS3[] = [];

// timeout: Boot the shared PGlite engine and complete schema before assertions.
beforeAll(
  async () => {
    db = await getTestDb();
  },
  { timeout: 30_000 },
);

afterEach(() => {
  for (const storage of storages.splice(0)) {
    storage.stop();
  }
  mock.restore();
});

afterAll(async () => {
  if (orgIds.length > 0) {
    await db
      .delete(legalHolds)
      .where(inArray(legalHolds.organizationId, orgIds));
    await deleteOrganizationsForTest(db, orgIds);
  }
  if (userIds.length > 0) {
    await db.delete(user).where(inArray(user.id, userIds));
  }
  await releaseTestDb();
});

/**
 * A document with versions 1 to 4, each holding a file. Version 3 was
 * withdrawn earlier and version 4 is current, so 2 is the one to promote.
 */
const seedDocument = async () => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  const version = (versionNumber: number) => ({
    fieldId: createSafeId<"field">(),
    fileId: createSafeId<"userFile">(),
    id: createSafeId<"entityVersion">(),
    versionNumber,
  });
  const first = version(1);
  const second = version(2);
  const withdrawn = version(3);
  const current = version(4);
  const versions = [first, second, withdrawn, current];

  await db.insert(organization).values({
    id: organizationId,
    name: "Version withdrawal",
    slug: organizationId,
    createdAt: SEEDED_AT,
  });
  orgIds.push(organizationId);
  await db.insert(user).values({
    id: userId,
    name: "Version withdrawal user",
    email: `${userId}@example.test`,
  });
  userIds.push(userId);
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Matter",
    reference: "M",
  });
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    kinds: ["document"],
  });
  await db.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "Kupní smlouva.docx",
  });
  await db.insert(entityVersions).values(
    versions.map(({ id, versionNumber }) => ({
      id,
      entityId,
      workspaceId,
      versionNumber,
      deletedAt: id === withdrawn.id ? SEEDED_AT : null,
    })),
  );
  await db.insert(fields).values(
    versions.map(({ fieldId, fileId, id }) => ({
      id: fieldId,
      entityVersionId: id,
      workspaceId,
      propertyId,
      content: {
        type: "file" as const,
        version: 1 as const,
        id: fileId,
        fileName: "Kupní smlouva.docx",
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: 8,
        encrypted: false,
        sha256Hex: "a".repeat(64),
        pdfFileId: null,
      },
    })),
  );
  await db
    .update(entities)
    .set({ currentVersionId: current.id })
    .where(eq(entities.id, entityId));
  await db.insert(searchDocuments).values({
    entityId,
    organizationId,
    workspaceId,
    kind: "document",
    title: "Kupní smlouva.docx",
  });

  const journal = createTransactionJournal();
  const storage = startFakeS3();
  storages.push(storage);
  const safeDb = journal.watch(
    asTestRaw<SafeDb>(
      createSafeDb(
        withQueryLogger(db, journal.logger),
        [workspaceId],
        organizationId,
        userId,
      ),
    ),
  );
  const events: AuditEvent[] = [];
  /** The current version each re-extraction found when it was asked for. */
  const extractedFrom: (string | null)[] = [];
  spyOn(extraction, "processExtraction").mockImplementation(async (id) => {
    journal.note(EXTRACTION);
    const [row] = await db
      .select({ currentVersionId: entities.currentVersionId })
      .from(entities)
      .where(eq(entities.id, id));
    extractedFrom.push(row?.currentVersionId ?? null);
  });

  const read = async () => {
    const [entity] = await db
      .select({ currentVersionId: entities.currentVersionId })
      .from(entities)
      .where(eq(entities.id, entityId));
    const rows = await db
      .select({
        id: entityVersions.id,
        deletedAt: entityVersions.deletedAt,
        deletedBy: entityVersions.deletedBy,
      })
      .from(entityVersions)
      .where(eq(entityVersions.entityId, entityId))
      .orderBy(entityVersions.versionNumber);
    return {
      currentVersionId: entity?.currentVersionId ?? null,
      live: rows.flatMap(({ deletedAt, id }) =>
        deletedAt === null ? [id] : [],
      ),
      withdrawnBy: new Map(
        rows.flatMap(({ deletedAt, deletedBy, id }) =>
          deletedAt === null ? [] : [[id, deletedBy] as const],
        ),
      ),
      files: await db.$count(fields, eq(fields.workspaceId, workspaceId)),
      searchable: await db.$count(
        searchDocuments,
        eq(searchDocuments.entityId, entityId),
      ),
      extracted: await db.$count(
        extractedContent,
        eq(extractedContent.entityId, entityId),
      ),
    };
  };

  return {
    current,
    entityId,
    events,
    extractedFrom,
    first,
    journal,
    organizationId,
    propertyId,
    read,
    safeDb,
    second,
    storage,
    userId,
    withdrawn,
    workspaceId,
    storeExtractedText: async (
      sourceEntityVersionId: SafeId<"entityVersion"> | null,
    ) => {
      await db.insert(extractedContent).values({
        entityId,
        organizationId,
        workspaceId,
        sourceEntityVersionId,
        ciphertext: Buffer.from("ciphertext"),
        iv: Buffer.from("iv"),
        charCount: 8,
      });
    },
    restore: async (versionId: SafeId<"entityVersion">) =>
      await restoreVersion.handler(
        createTestHandlerContext<Parameters<typeof restoreVersion.handler>[0]>({
          workspaceId,
          session: { activeOrganizationId: organizationId },
          user: { id: userId, email: `${userId}@example.test` },
          params: { workspaceId, entityId, versionId },
          safeDb,
          scopedDb: NO_DB,
          audit: async () => undefined,
        }),
      ),
    withdraw: async (versionId: SafeId<"entityVersion">) =>
      await Result.gen(() =>
        deleteEntityVersionHandler({
          safeDb,
          workspaceId,
          entityId,
          versionId,
          deletedByUserId: userId,
          recordAuditEvent: async (_tx, recorded) => {
            events.push(...[recorded].flat());
          },
        }),
      ),
  };
};

/** 64 hexadecimal digits, unique to `id`. */
const tokenHash = (id: string) => id.replaceAll("-", "").repeat(2);

/** A read of versions that skips withdrawn ones. */
const readsLiveVersions = (entry: string) =>
  entry.startsWith("select") &&
  entry.includes('"entity_versions"') &&
  /"deleted_at" is null/iu.test(entry);

type Seeded = Awaited<ReturnType<typeof seedDocument>>;

const joinRoom = async (
  { entityId, propertyId, workspaceId }: Seeded,
  versions: {
    baseVersionId: SafeId<"entityVersion">;
    sourceVersionId: SafeId<"entityVersion">;
  },
) => {
  await db.insert(folioCollabRooms).values({
    ...versions,
    id: createSafeId<"folioCollabRoom">(),
    workspaceId,
    entityId,
    propertyId,
    fileName: "Kupní smlouva.docx",
    yjsSnapshotFileId: createSafeId<"userFile">(),
    docxCheckpointFileId: createSafeId<"userFile">(),
    lastActivityAt: SEEDED_AT,
  });
};

const openDesktopSession = async (
  { entityId, propertyId, userId, workspaceId }: Seeded,
  {
    baseVersionId,
    status,
  }: {
    baseVersionId: SafeId<"entityVersion">;
    status: "open" | "finalized";
  },
) => {
  const id = createSafeId<"desktopEditSession">();
  await db.insert(desktopEditSessions).values({
    id,
    workspaceId,
    entityId,
    propertyId,
    baseVersionId,
    createdBy: userId,
    fileType: "docx",
    fileName: "Kupní smlouva.docx",
    checkpointFileId: createSafeId<"userFile">(),
    sessionTokenHash: tokenHash(id),
    tokenExpiresAt: SEEDED_AT,
    status,
  });
  return id;
};

const openSigning = async (
  { entityId, propertyId, userId, workspaceId }: Seeded,
  baseVersionId: SafeId<"entityVersion">,
) => {
  const id = createSafeId<"pdfSigningSession">();
  await db.insert(pdfSigningSessions).values({
    id,
    workspaceId,
    entityId,
    propertyId,
    baseVersionId,
    createdBy: userId,
    handoffTokenHash: tokenHash(id),
    handoffExpiresAt: SEEDED_AT,
    tokenExpiresAt: SEEDED_AT,
    status: "open",
  });
  return id;
};

describe("withdrawing a document version", () => {
  test("the current version gives way to the newest live one, and its row and files stay", async () => {
    const seeded = await seedDocument();
    await seeded.storeExtractedText(seeded.current.id);

    const result = await seeded.withdraw(seeded.current.id);

    expect(Result.isOk(result) && result.value).toEqual({ deleted: true });
    expect(await seeded.read()).toEqual({
      currentVersionId: seeded.second.id,
      live: [seeded.first.id, seeded.second.id],
      withdrawnBy: new Map([
        [seeded.withdrawn.id, null],
        [seeded.current.id, seeded.userId],
      ]),
      files: 4,
      searchable: 0,
      extracted: 0,
    });
    expect(seeded.storage.requests).toEqual([]);
    // The promoted version is read again, and only once that is committed.
    expect(seeded.extractedFrom).toEqual([seeded.second.id]);
    expect(
      seeded.journal.find((entry) => entry === EXTRACTION),
    ).toBeGreaterThan(seeded.journal.find((entry) => entry === JOURNAL.commit));
    expect(seeded.events).toEqual([
      {
        action: "delete",
        resourceType: "entity_version",
        resourceId: seeded.current.id,
        changes: {
          deleted: {
            old: { entityId: seeded.entityId, versionNumber: 4 },
            new: null,
          },
        },
      },
      {
        action: "update",
        resourceType: "entity",
        resourceId: seeded.entityId,
        changes: {
          currentVersionId: { old: seeded.current.id, new: seeded.second.id },
        },
      },
    ]);
  });

  test("a withdrawn version's number is not given to the next version", async () => {
    const seeded = await seedDocument();
    const allocate = async () =>
      await db.transaction(
        async (tx) =>
          await nextEntityVersionNumber(testTransaction(tx), {
            entityId: seeded.entityId,
            workspaceId: seeded.workspaceId,
          }),
      );
    expect(await allocate()).toBe(5);

    expect(Result.isOk(await seeded.withdraw(seeded.current.id))).toBe(true);

    expect(await allocate()).toBe(5);
  });

  test("text of unknown origin goes with the current version", async () => {
    const seeded = await seedDocument();
    await seeded.storeExtractedText(null);

    expect(Result.isOk(await seeded.withdraw(seeded.current.id))).toBe(true);

    expect((await seeded.read()).extracted).toBe(0);
  });

  test("text of unknown origin stays when an older version goes", async () => {
    const seeded = await seedDocument();
    await seeded.storeExtractedText(null);

    expect(Result.isOk(await seeded.withdraw(seeded.first.id))).toBe(true);

    expect((await seeded.read()).extracted).toBe(1);
  });

  test("an older version leaves the current one and its text in place, but search is rebuilt without it", async () => {
    const seeded = await seedDocument();
    await seeded.storeExtractedText(seeded.current.id);

    expect(Result.isOk(await seeded.withdraw(seeded.first.id))).toBe(true);

    expect(await seeded.read()).toMatchObject({
      currentVersionId: seeded.current.id,
      live: [seeded.second.id, seeded.current.id],
      searchable: 0,
      extracted: 1,
    });
    const repair = seeded.journal.find((entry) =>
      entry.startsWith('insert into "search_projection_repair_queue"'),
    );
    expect(repair).toBeGreaterThan(-1);
    expect(repair).toBeLessThan(
      seeded.journal.find((entry) => entry === JOURNAL.commit),
    );
    expect(seeded.extractedFrom).toEqual([]);
    expect(seeded.events.map(({ resourceId }) => resourceId)).toEqual([
      seeded.first.id,
    ]);
  });

  test("open editing and signing of that version end; other sessions are untouched", async () => {
    const seeded = await seedDocument();
    const editing = await openDesktopSession(seeded, {
      baseVersionId: seeded.current.id,
      status: "open",
    });
    const finished = await openDesktopSession(seeded, {
      baseVersionId: seeded.current.id,
      status: "finalized",
    });
    const signing = await openSigning(seeded, seeded.current.id);

    expect(Result.isOk(await seeded.withdraw(seeded.current.id))).toBe(true);

    const sessions = await db
      .select({
        id: desktopEditSessions.id,
        closed: desktopEditSessions.closedAt,
        status: desktopEditSessions.status,
      })
      .from(desktopEditSessions)
      .where(eq(desktopEditSessions.entityId, seeded.entityId));
    expect(
      new Map(
        sessions.map(({ closed, id, status }) => [
          id,
          { closed: closed !== null, status },
        ]),
      ),
    ).toEqual(
      new Map([
        [editing, { closed: true, status: "cancelled" }],
        [finished, { closed: false, status: "finalized" }],
      ]),
    );
    const [signed] = await db
      .select({
        closed: pdfSigningSessions.closedAt,
        closeReason: pdfSigningSessions.closeReason,
        status: pdfSigningSessions.status,
      })
      .from(pdfSigningSessions)
      .where(eq(pdfSigningSessions.id, signing));
    expect(signed).toEqual({
      closed: expect.any(Date),
      closeReason: "base_version_diverged",
      status: "cancelled",
    });
    expect(
      seeded.events.slice(2).map(({ changes, resourceId }) => ({
        changes,
        resourceId,
      })),
    ).toEqual(
      [editing, signing].map((resourceId) => ({
        changes: { status: { old: "open", new: "cancelled" } },
        resourceId,
      })),
    );
  });

  test("editing that starts from another version goes on", async () => {
    const seeded = await seedDocument();
    const editing = await openDesktopSession(seeded, {
      baseVersionId: seeded.current.id,
      status: "open",
    });
    const signing = await openSigning(seeded, seeded.current.id);

    expect(Result.isOk(await seeded.withdraw(seeded.first.id))).toBe(true);

    const open = [
      ...(await db
        .select({ id: desktopEditSessions.id })
        .from(desktopEditSessions)
        .where(eq(desktopEditSessions.status, "open"))),
      ...(await db
        .select({ id: pdfSigningSessions.id })
        .from(pdfSigningSessions)
        .where(eq(pdfSigningSessions.status, "open"))),
    ].map(({ id }): string => id);
    expect(open).toEqual(expect.arrayContaining([editing, signing]));
  });

  test("whoever edits or signs the version is locked before the document", async () => {
    // Saving an edit takes the same locks in this order; the opposite order
    // here could deadlock with it.
    const seeded = await seedDocument();

    expect(Result.isOk(await seeded.withdraw(seeded.current.id))).toBe(true);

    const { journal } = seeded;
    const editors = [
      "desktop_edit_sessions",
      "folio_collab_rooms",
      "pdf_signing_sessions",
    ].map((table) => journal.lockOf(table));
    expect(Math.min(...editors)).toBeGreaterThan(-1);
    expect(journal.lockOf("entities")).toBeGreaterThan(Math.max(...editors));
  });

  test("the versions are counted under the document's lock, in the transaction that withdraws one", async () => {
    // Two withdrawals at once would otherwise each see the other's version as
    // live and leave the document with none.
    const seeded = await seedDocument();

    expect(Result.isOk(await seeded.withdraw(seeded.current.id))).toBe(true);

    const { journal } = seeded;
    expect(journal.lockOf("entities")).toBeGreaterThan(-1);
    expect(journal.find(readsLiveVersions)).toBeGreaterThan(
      journal.lockOf("entities"),
    );
    expect(journal.entries.filter((entry) => entry === JOURNAL.begin)).toEqual([
      JOURNAL.begin,
    ]);
  });
});

describe("restoring a document version", () => {
  test("the version is read under the document's lock, so one being withdrawn is not brought back", async () => {
    const seeded = await seedDocument();

    const restored = await seeded.restore(seeded.first.id);

    expect(restored).toMatchObject({ versionNumber: 5 });
    const { journal } = seeded;
    expect(journal.lockOf("entities")).toBeGreaterThan(-1);
    expect(journal.find(readsLiveVersions)).toBeGreaterThan(
      journal.lockOf("entities"),
    );
    expect(journal.find((entry) => entry === EXTRACTION)).toBeGreaterThan(
      journal.find((entry) => entry === JOURNAL.commit),
    );
  });
});

describe("editing that depends on a version", () => {
  // Withdrawing ends desktop edits and signing, and is refused for shared
  // rooms; see the tests around this one. A table added here needs its own.
  test("every table that starts from a version is known here", () => {
    const tables = Object.values(schema)
      .filter((value) => is(value, PgTable))
      .map((table) => getTableConfig(table))
      .filter(({ columns }) =>
        columns.some(({ name }) => name === "base_version_id"),
      )
      .map(({ name }) => name);
    expect(tables.toSorted()).toEqual([
      "desktop_edit_sessions",
      "folio_collab_rooms",
      "pdf_signing_sessions",
    ]);
  });

  test("a withdrawn version's file is served to no editor", async () => {
    const { current, propertyId, safeDb, withdrawn, workspaceId } =
      await seedDocument();
    const read = async (entityVersionId: SafeId<"entityVersion">) =>
      Result.unwrap(
        await safeDb(async (tx) => {
          const target = { entityVersionId, propertyId, tx, workspaceId };
          return {
            shared: await readVersionDocxTarget(target),
            desktop: await readVersionDesktopEditTarget({
              ...target,
              fileType: "docx",
            }),
          };
        }),
      );

    const live = await read(current.id);
    expect(live.shared).toMatchObject({ id: current.fileId });
    expect(live.desktop).not.toBeNull();
    expect(await read(withdrawn.id)).toEqual({ shared: null, desktop: null });
  });
});

describe("a version that cannot be withdrawn", () => {
  const BUSY = "Wait for document processing to finish before deleting";
  const IN_ROOM = "This version is required by a collaborative editing room";
  const MISSING = "Version not found";

  const refusals: {
    name: string;
    refusal: { status: number; code?: string; message?: string };
    /** Sets the scene and names the version to withdraw. */
    arrange: (seeded: Seeded) => Promise<SafeId<"entityVersion">>;
  }[] = [
    {
      name: "is the base of a shared editing room",
      refusal: { status: 409, message: IN_ROOM },
      arrange: async (seeded) => {
        await joinRoom(seeded, {
          baseVersionId: seeded.first.id,
          sourceVersionId: seeded.current.id,
        });
        return seeded.first.id;
      },
    },
    {
      name: "is the source of a shared editing room",
      refusal: { status: 409, message: IN_ROOM },
      arrange: async (seeded) => {
        await joinRoom(seeded, {
          baseVersionId: seeded.first.id,
          sourceVersionId: seeded.current.id,
        });
        return seeded.current.id;
      },
    },
    {
      name: "is being read by OCR",
      refusal: { status: 409, message: BUSY },
      arrange: async (seeded) => {
        await db.insert(documentProcessingRuns).values({
          id: createSafeId<"documentProcessingRun">(),
          organizationId: seeded.organizationId,
          workspaceId: seeded.workspaceId,
          entityId: seeded.entityId,
          entityVersionId: seeded.current.id,
          fieldId: seeded.current.fieldId,
          sourceFileId: seeded.current.fileId,
          sourceSha256Hex: "a".repeat(64),
          kind: "ocr",
          requestSource: "manual",
          status: "running",
        });
        return seeded.current.id;
      },
    },
    {
      name: "is on legal hold with its document",
      refusal: { status: 409, code: "legal_hold_active" },
      arrange: async (seeded) => {
        await db.insert(legalHolds).values({
          id: createSafeId<"legalHold">(),
          organizationId: seeded.organizationId,
          scopeType: "entity",
          entityId: seeded.entityId,
          reason: "Litigation",
          placedBy: "counsel",
        });
        return seeded.first.id;
      },
    },
    {
      name: "was withdrawn before",
      refusal: { status: 404, message: MISSING },
      arrange: async (seeded) => seeded.withdrawn.id,
    },
    {
      name: "belongs to another document",
      refusal: { status: 404, message: MISSING },
      arrange: async () => (await seedDocument()).current.id,
    },
    {
      name: "is the only live one, however many were withdrawn",
      refusal: {
        status: 400,
        message: "Cannot delete the only remaining version",
      },
      arrange: async (seeded) => {
        await db
          .update(entityVersions)
          .set({ deletedAt: SEEDED_AT })
          .where(
            inArray(entityVersions.id, [seeded.first.id, seeded.second.id]),
          );
        return seeded.current.id;
      },
    },
  ];

  test.each(refusals)("one that $name", async ({ arrange, refusal }) => {
    const seeded = await seedDocument();
    await seeded.storeExtractedText(seeded.current.id);
    const versionId = await arrange(seeded);
    const before = await seeded.read();

    const result = await seeded.withdraw(versionId);

    expect(Result.isError(result) && result.error).toMatchObject(refusal);
    expect(await seeded.read()).toEqual(before);
    expect(before.live).toContain(seeded.current.id);
    expect(seeded.events).toEqual([]);
    expect(seeded.extractedFrom).toEqual([]);
  });
});
