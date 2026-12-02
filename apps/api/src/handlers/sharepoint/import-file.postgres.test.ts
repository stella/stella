import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";

import { entities, entityVersions, sharepointFileLinks } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import {
  importSharepointFile,
  type SharepointImportResult,
} from "@/api/handlers/sharepoint/import-file";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { secretSchema } from "@/api/lib/secret-brands";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { withTestFetchInterceptor } from "@/api/tests/helpers/test-fetch";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const DRIVE_ID = "b!litigationDocuments";
const SHAREPOINT_HOST = "kanzlei-berger.sharepoint.com";
const accessToken = v.parse(secretSchema, "graph-access-token");

let testDb: TestDatabase;
let ids: TestIds;
let s3: FakeS3;

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(() => {
  s3 = startFakeS3();
});

afterEach(() => {
  s3.stop();
});

type DriveFile = { name: string; eTag: string; bytes: Uint8Array };

type FakeDrive = {
  files: Map<string, DriveFile>;
  /** Runs when a download reaches Graph, before it answers. */
  beforeDownload?: (itemId: string) => Promise<Uint8Array | undefined>;
};

const textBytes = (text: string) => new TextEncoder().encode(text);

/**
 * One drive served the way Microsoft Graph serves it: the item at
 * `/drives/{drive}/items/{item}`, its content as a redirect to a
 * pre-authenticated SharePoint address. Every other request goes through.
 */
const withFakeDrive = async <T>(drive: FakeDrive, run: () => Promise<T>) =>
  await withTestFetchInterceptor(async (input, init, delegate) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "graph.microsoft.com") {
      const [, itemId, content] =
        /^\/v1\.0\/drives\/[^/]+\/items\/([^/]+)(\/content)?$/u.exec(
          url.pathname,
        ) ?? [];
      const file = drive.files.get(decodeURIComponent(itemId ?? ""));
      if (itemId === undefined || file === undefined) {
        return Response.json(
          { error: { code: "itemNotFound" } },
          { status: 404 },
        );
      }
      if (content !== undefined) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: `https://${SHAREPOINT_HOST}/download/${itemId}`,
          },
        });
      }
      return Response.json({
        id: itemId,
        name: file.name,
        size: file.bytes.byteLength,
        webUrl: `https://${SHAREPOINT_HOST}/sites/litigation/${encodeURIComponent(file.name)}`,
        eTag: file.eTag,
        lastModifiedDateTime: "2026-11-30T09:15:00Z",
        file: { mimeType: "text/plain" },
        parentReference: { driveId: DRIVE_ID },
      });
    }
    if (url.hostname === SHAREPOINT_HOST) {
      const itemId = url.pathname.split("/").at(-1) ?? "";
      const served = await drive.beforeDownload?.(itemId);
      const file = drive.files.get(itemId);
      return file === undefined
        ? new Response(null, { status: 404 })
        : new Response(served ?? file.bytes);
    }
    return await delegate(input, init);
  }, run);

const recordAuditEvent: AuditRecorder = async () => {};

/** A matter owner importing into matter A1, each call with its own database handles. */
const importItem = async (itemId: string) =>
  (
    await importSharepointFile({
      accessToken,
      ref: { driveId: DRIVE_ID, itemId },
      target: {
        safeDb: executeRowsSafeDb(
          createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
        ),
        scopedDb: executeRowsScopedDb(
          createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
        ),
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        workspace: { id: ids.wsA1, status: "active" },
        userId: ids.userA1,
        memberRole: sessionMemberRole("owner"),
        recordAuditEvent,
        parentId: null,
      },
    })
  ).unwrap();

const linksOf = async (itemId: string) =>
  await testDb
    .select()
    .from(sharepointFileLinks)
    .where(
      and(
        eq(sharepointFileLinks.workspaceId, ids.wsA1),
        eq(sharepointFileLinks.driveId, DRIVE_ID),
        eq(sharepointFileLinks.itemId, itemId),
      ),
    );

/** Every document of the matter with a version copied from the item. */
const documentsFrom = async (itemId: string) => {
  const rows = await testDb
    .selectDistinct({ entityId: entityVersions.entityId })
    .from(entityVersions)
    .where(
      and(
        eq(entityVersions.workspaceId, ids.wsA1),
        sql`${entityVersions.source} @> ${JSON.stringify({ kind: "sharepoint", driveId: DRIVE_ID, itemId })}::text::jsonb`,
      ),
    );
  return rows.map(({ entityId }) => entityId);
};

const currentVersionOf = async (entityId: SafeId<"entity">) => {
  const [entity] = await testDb
    .select({ currentVersionId: entities.currentVersionId })
    .from(entities)
    .where(eq(entities.id, entityId));
  return (
    entity?.currentVersionId ?? panic("The document has no current version")
  );
};

const entityIdOf = (result: SharepointImportResult) => {
  switch (result.status) {
    case "created":
    case "versioned":
    case "unchanged":
      return result.entityId;
    case "failed":
    case "deferred":
      return panic(`The import stored nothing: ${JSON.stringify(result)}`);
    default:
      result satisfies never;
      return panic("Unhandled import result");
  }
};

/** Holds every download until `count` of them have reached the drive. */
const downloadBarrier = (count: number) => {
  const state = { arrived: 0 };
  const all = Promise.withResolvers<undefined>();
  return {
    state,
    wait: async () => {
      state.arrived += 1;
      if (state.arrived === count) {
        all.resolve(undefined);
      }
      await all.promise;
    },
  };
};

describe("importing a SharePoint file into a matter (database)", () => {
  test("importing an item twice keeps one document and one link, and a content change moves the link", async () => {
    const itemId = "01ENGAGEMENTLETTER";
    const file = {
      name: "Engagement letter.txt",
      eTag: '"{5D1E0A2B-7C41-4F0B-9B7E-2A6C1D3E4F50},1"',
      bytes: textBytes("Engagement letter, Berger & Lindqvist, first draft\n"),
    };
    const drive: FakeDrive = { files: new Map([[itemId, file]]) };

    const first = await withFakeDrive(
      drive,
      async () => await importItem(itemId),
    );
    const again = await withFakeDrive(
      drive,
      async () => await importItem(itemId),
    );
    expect(first.status).toBe("created");
    expect(again).toMatchObject({
      status: "unchanged",
      entityId: entityIdOf(first),
    });

    const entityId = entityIdOf(first);
    expect(await documentsFrom(itemId)).toEqual([entityId]);
    expect(await linksOf(itemId)).toEqual([
      expect.objectContaining({
        organizationId: ids.orgA,
        entityId,
        syncedVersionId: await currentVersionOf(entityId),
        remoteContentHash: sha256Hex(file.bytes),
        remoteEtag: file.eTag,
        createdBy: ids.userA1,
      }),
    ]);

    drive.files.set(itemId, {
      ...file,
      eTag: '"{5D1E0A2B-7C41-4F0B-9B7E-2A6C1D3E4F50},2"',
      bytes: textBytes("Engagement letter, Berger & Lindqvist, signed\n"),
    });
    const changed = await withFakeDrive(
      drive,
      async () => await importItem(itemId),
    );
    expect(changed).toMatchObject({
      status: "versioned",
      entityId,
      versionNumber: 2,
    });
    expect(await documentsFrom(itemId)).toEqual([entityId]);
    expect(await linksOf(itemId)).toEqual([
      expect.objectContaining({
        entityId,
        syncedVersionId: await currentVersionOf(entityId),
        remoteContentHash: sha256Hex(
          textBytes("Engagement letter, Berger & Lindqvist, signed\n"),
        ),
        remoteEtag: '"{5D1E0A2B-7C41-4F0B-9B7E-2A6C1D3E4F50},2"',
      }),
    ]);
  });

  test("two imports of one item at once keep one document", async () => {
    const itemId = "01STATEMENTOFCLAIM";
    const bytes = textBytes("Statement of claim, case 4 C 118/26\n");
    const barrier = downloadBarrier(2);
    const drive: FakeDrive = {
      files: new Map([
        [itemId, { name: "Statement of claim.txt", eTag: '"{A1},1"', bytes }],
      ]),
      beforeDownload: async () => {
        await barrier.wait();
        return undefined;
      },
    };

    const results = await withFakeDrive(
      drive,
      async () => await Promise.all([importItem(itemId), importItem(itemId)]),
    );

    // Each import looks the item up before it downloads, so both passed the
    // lookup with nothing linked, and both wrote their bytes: the race the
    // link's unique key decides.
    expect(barrier.state.arrived).toBe(2);
    expect(s3.requests.filter(({ method }) => method === "PUT")).toHaveLength(
      2,
    );
    expect(results.map(({ status }) => status).toSorted()).toEqual([
      "created",
      "unchanged",
    ]);
    const winner = entityIdOf(results[0]);
    expect(entityIdOf(results[1])).toBe(winner);
    expect(await documentsFrom(itemId)).toEqual([winner]);
    expect(await linksOf(itemId)).toHaveLength(1);
    // The losing document's bytes were reclaimed with its rolled-back write.
    expect(
      s3.requests.filter(({ method }) => method === "DELETE"),
    ).toHaveLength(1);
  });

  test("an import that lost the race with newer bytes adds them as a version of the winner's document", async () => {
    const itemId = "01SETTLEMENTPROPOSAL";
    const older = textBytes("Settlement proposal, 12 November\n");
    const newer = textBytes("Settlement proposal, 19 November, revised\n");
    const barrier = downloadBarrier(2);
    const served = [older, newer];
    const drive: FakeDrive = {
      files: new Map([
        [
          itemId,
          { name: "Settlement proposal.txt", eTag: '"{B2},3"', bytes: older },
        ],
      ]),
      beforeDownload: async () => {
        const bytes = served.shift();
        await barrier.wait();
        return bytes;
      },
    };

    const results = await withFakeDrive(
      drive,
      async () => await Promise.all([importItem(itemId), importItem(itemId)]),
    );

    expect(barrier.state.arrived).toBe(2);
    expect(results.map(({ status }) => status).toSorted()).toEqual([
      "created",
      "versioned",
    ]);
    const entityId = entityIdOf(results[0]);
    expect(entityIdOf(results[1])).toBe(entityId);
    expect(await documentsFrom(itemId)).toEqual([entityId]);
    const currentVersionId = await currentVersionOf(entityId);
    const [current] = await testDb
      .select({ source: entityVersions.source })
      .from(entityVersions)
      .where(eq(entityVersions.id, currentVersionId));
    expect(current?.source?.kind).toBe("sharepoint");
    expect(await linksOf(itemId)).toEqual([
      expect.objectContaining({
        entityId,
        syncedVersionId: currentVersionId,
        remoteContentHash:
          current?.source?.kind === "sharepoint"
            ? current.source.contentHash
            : null,
      }),
    ]);
  });

  test("an item imported before links existed is linked on its next import", async () => {
    const itemId = "01POWEROFATTORNEY";
    const file = {
      name: "Power of attorney.txt",
      eTag: '"{C3},1"',
      bytes: textBytes("Power of attorney granted to Berger & Lindqvist\n"),
    };
    const drive: FakeDrive = { files: new Map([[itemId, file]]) };
    const first = await withFakeDrive(
      drive,
      async () => await importItem(itemId),
    );
    const entityId = entityIdOf(first);
    // What an import made before the link table left behind: the version's
    // `sharepoint` source and no link.
    await testDb
      .delete(sharepointFileLinks)
      .where(eq(sharepointFileLinks.entityId, entityId));
    expect(await linksOf(itemId)).toEqual([]);
    const writesBefore = s3.requests.filter(({ method }) => method === "PUT");

    const again = await withFakeDrive(
      drive,
      async () => await importItem(itemId),
    );

    // Nothing was written for the document, not even a document rolled back
    // after losing to the link, so the link is the repair's.
    expect(again).toMatchObject({ status: "unchanged", entityId });
    expect(s3.requests.filter(({ method }) => method === "PUT")).toEqual(
      writesBefore,
    );
    expect(await documentsFrom(itemId)).toEqual([entityId]);
    expect(await linksOf(itemId)).toEqual([
      expect.objectContaining({
        entityId,
        syncedVersionId: await currentVersionOf(entityId),
        remoteContentHash: sha256Hex(file.bytes),
        remoteEtag: file.eTag,
        createdBy: ids.userA1,
      }),
    ]);
  });

  test("after the copied version is deleted, a re-import adds a version to the same document", async () => {
    const itemId = "01DEFENCEBRIEF";
    const file = {
      name: "Defence brief.txt",
      eTag: '"{D4},1"',
      bytes: textBytes("Defence brief, first version\n"),
    };
    const drive: FakeDrive = { files: new Map([[itemId, file]]) };
    const created = await withFakeDrive(
      drive,
      async () => await importItem(itemId),
    );
    const entityId = entityIdOf(created);
    const firstVersionId = await currentVersionOf(entityId);
    drive.files.set(itemId, {
      ...file,
      eTag: '"{D4},2"',
      bytes: textBytes("Defence brief, filed version\n"),
    });
    await withFakeDrive(drive, async () => await importItem(itemId));
    const [link] = await linksOf(itemId);
    const copiedVersionId =
      link?.syncedVersionId ?? panic("The import left no synced version");
    expect(copiedVersionId).not.toBe(firstVersionId);

    // The state version deletion leaves: the copied version tombstoned, the
    // document's current version moved back to the one before it.
    await testDb
      .update(entities)
      .set({ currentVersionId: firstVersionId })
      .where(eq(entities.id, entityId));
    await testDb
      .update(entityVersions)
      .set({
        deletedAt: new Date("2026-11-30T16:20:00Z"),
        deletedBy: ids.userA1,
      })
      .where(eq(entityVersions.id, copiedVersionId));

    const restored = await withFakeDrive(
      drive,
      async () => await importItem(itemId),
    );

    expect(restored).toMatchObject({
      status: "versioned",
      entityId,
      versionNumber: 3,
    });
    expect(await documentsFrom(itemId)).toEqual([entityId]);
    expect(await linksOf(itemId)).toEqual([
      expect.objectContaining({
        entityId,
        syncedVersionId: await currentVersionOf(entityId),
      }),
    ]);
  });

  test("deleting the document deletes its link", async () => {
    const itemId = "01WITNESSSTATEMENT";
    const drive: FakeDrive = {
      files: new Map([
        [
          itemId,
          {
            name: "Witness statement.txt",
            eTag: '"{E5},1"',
            bytes: textBytes("Witness statement of Ingrid Halvorsen\n"),
          },
        ],
      ]),
    };
    const created = await withFakeDrive(
      drive,
      async () => await importItem(itemId),
    );
    expect(await linksOf(itemId)).toHaveLength(1);

    await testDb.delete(entities).where(eq(entities.id, entityIdOf(created)));

    expect(await linksOf(itemId)).toEqual([]);
  });
});
