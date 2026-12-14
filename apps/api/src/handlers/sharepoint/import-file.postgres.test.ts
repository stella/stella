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

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
} from "@stll/api-contract/sharepoint";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { sha256Hex } from "@stll/sha256/bun";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  entities,
  entityVersions,
  properties,
  sharepointFileLinks,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { readDocumentLink } from "@/api/handlers/sharepoint/file-links";
import {
  importSharepointFile,
  type SharepointImportResult,
} from "@/api/handlers/sharepoint/import-file";
import { pullLink } from "@/api/handlers/sharepoint/sync/pull-link";
import {
  pushLinkedDocument,
  readPushableLink,
  recognisePushConservatively,
  syncedPushableLink,
} from "@/api/handlers/sharepoint/sync/push-link";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { secretSchema } from "@/api/lib/secret-brands";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  type GatedTestClientScope,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createFakeGraph } from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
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

const discardAuditEvent: AuditRecorder = async () => {};

/** A matter owner importing into matter A1, each call with its own database handles. */
const importItem = async (
  itemId: string,
  recordAuditEvent: AuditRecorder = discardAuditEvent,
) =>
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
        mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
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

/**
 * Holds every download until `count` of them have reached the drive. An
 * import that ends early releases the others (`release`), so none stays
 * parked; the test still asserts that `count` arrived.
 */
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
    release: () => all.resolve(undefined),
  };
};

/**
 * Waits for imports that meet at `barrier` to settle, each releasing it when
 * it ends, so none is left parked once the drive is restored.
 */
const settleAtBarrier = async (
  barrier: ReturnType<typeof downloadBarrier>,
  imports: readonly Promise<unknown>[],
) => {
  await Promise.allSettled(
    imports.map(async (imported) => await imported.finally(barrier.release)),
  );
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

    const results = await withFakeDrive(drive, async () => {
      const imports = [importItem(itemId), importItem(itemId)] as const;
      await settleAtBarrier(barrier, imports);
      return await Promise.all(imports);
    });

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
    const olderImported = Promise.withResolvers<undefined>();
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
        if (bytes === newer) {
          // Both imports have looked the item up and found nothing; the one
          // holding the older bytes creates the document first.
          await olderImported.promise;
        }
        return bytes;
      },
    };

    const results = await withFakeDrive(drive, async () => {
      const imports = [importItem(itemId), importItem(itemId)] as const;
      // The import holding the newer bytes cannot end before this resolves,
      // so the first to end, however it ends, is the older one.
      const release = () => olderImported.resolve(undefined);
      const settled = settleAtBarrier(barrier, imports);
      await Promise.race(imports).then(release, release);
      await settled;
      return await Promise.all(imports);
    });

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
    expect(current?.source).toMatchObject({
      kind: "sharepoint",
      contentHash: sha256Hex(newer),
    });
    expect(await linksOf(itemId)).toEqual([
      expect.objectContaining({
        entityId,
        syncedVersionId: currentVersionId,
        remoteContentHash: sha256Hex(newer),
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
    // What an earlier import by another member left behind: the version's
    // `sharepoint` source, its author, and no link.
    await testDb
      .delete(sharepointFileLinks)
      .where(eq(sharepointFileLinks.entityId, entityId));
    await testDb
      .update(entityVersions)
      .set({ createdBy: ids.userA2 })
      .where(eq(entityVersions.id, await currentVersionOf(entityId)));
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
        // The earlier import's author, not the member re-importing now.
        createdBy: ids.userA2,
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

  test("an item imported before links existed keeps its document when its copied version was deleted", async () => {
    const itemId = "01EXPERTOPINION";
    const file = {
      name: "Expert opinion.txt",
      eTag: '"{G8},1"',
      bytes: textBytes("Expert opinion, draft\n"),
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
      eTag: '"{G8},2"',
      bytes: textBytes("Expert opinion, signed\n"),
    });
    await withFakeDrive(drive, async () => await importItem(itemId));
    const copiedVersionId = await currentVersionOf(entityId);
    // What an earlier import left behind, after its version was deleted: no
    // link, the copied version tombstoned, and a current version that did
    // not come from SharePoint.
    await testDb
      .delete(sharepointFileLinks)
      .where(eq(sharepointFileLinks.entityId, entityId));
    await testDb
      .update(entities)
      .set({ currentVersionId: firstVersionId })
      .where(eq(entities.id, entityId));
    await testDb
      .update(entityVersions)
      .set({ source: null })
      .where(eq(entityVersions.id, firstVersionId));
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

  test("an item imported before links existed is linked without an author once that author has left the organization", async () => {
    const itemId = "01COURTORDER";
    const file = {
      name: "Court order.txt",
      eTag: '"{H9},1"',
      bytes: textBytes("Order of 24 November, case 4 C 118/26\n"),
    };
    const drive: FakeDrive = { files: new Map([[itemId, file]]) };
    const first = await withFakeDrive(
      drive,
      async () => await importItem(itemId),
    );
    const entityId = entityIdOf(first);
    await testDb
      .delete(sharepointFileLinks)
      .where(eq(sharepointFileLinks.entityId, entityId));
    // A version keeps its author's id after the member is removed or the
    // account deleted.
    await testDb
      .update(entityVersions)
      .set({ createdBy: mintAuthProviderId<"user">() })
      .where(eq(entityVersions.id, await currentVersionOf(entityId)));

    const again = await withFakeDrive(
      drive,
      async () => await importItem(itemId),
    );

    expect(again).toMatchObject({ status: "unchanged", entityId });
    expect(await linksOf(itemId)).toEqual([
      expect.objectContaining({ entityId, createdBy: null }),
    ]);
  });

  test("the audit event of a re-imported version carries its SharePoint source", async () => {
    const itemId = "01HEARINGMINUTES";
    const file = {
      name: "Hearing minutes.txt",
      eTag: '"{J1},1"',
      bytes: textBytes("Minutes of the hearing, draft\n"),
    };
    const drive: FakeDrive = { files: new Map([[itemId, file]]) };
    await withFakeDrive(drive, async () => await importItem(itemId));
    const revised = textBytes("Minutes of the hearing, approved\n");
    drive.files.set(itemId, { ...file, eTag: '"{J1},2"', bytes: revised });
    const events: AuditEvent[] = [];

    await withFakeDrive(
      drive,
      async () =>
        await importItem(itemId, async (_tx, event) => {
          events.push(...[event].flat());
        }),
    );

    expect(
      events
        .filter(
          ({ action, resourceType }) =>
            action === AUDIT_ACTION.CREATE &&
            resourceType === AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
        )
        .map(({ metadata }) => metadata?.["source"]),
    ).toEqual([
      {
        kind: "sharepoint",
        driveId: DRIVE_ID,
        itemId,
        eTag: '"{J1},2"',
        webUrl: `https://${SHAREPOINT_HOST}/sites/litigation/${encodeURIComponent(file.name)}`,
        contentHash: sha256Hex(revised),
      },
    ]);
  });

  test("a re-import of the same bytes after a rename brings the link back in sync at the new tags", async () => {
    const itemId = "01SETTLEMENTDRAFT";
    // Graph gives no cTag here, so a check cannot tell a rename from an edit.
    const file = {
      name: "Settlement draft.txt",
      eTag: '"{K1},1"',
      bytes: textBytes("Settlement terms, draft\n"),
    };
    const drive: FakeDrive = { files: new Map([[itemId, file]]) };
    const entityId = entityIdOf(
      await withFakeDrive(drive, async () => await importItem(itemId)),
    );
    const renamed = { ...file, name: "Settlement final.txt", eTag: '"{K1},2"' };
    drive.files.set(itemId, renamed);
    // The check saw the new ETag and reported SharePoint ahead.
    await testDb
      .update(sharepointFileLinks)
      .set({
        mode: SHAREPOINT_FILE_LINK_MODE.synced,
        syncUserId: ids.userA1,
        nextCheckAt: new Date("2026-12-07T09:00:00Z"),
        status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        seenEtag: renamed.eTag,
        seenAt: new Date("2026-12-07T09:00:00Z"),
        generation: sql`${sharepointFileLinks.generation} + 1`,
      })
      .where(eq(sharepointFileLinks.entityId, entityId));
    const events: AuditEvent[] = [];

    const again = await withFakeDrive(
      drive,
      async () =>
        await importItem(itemId, async (_tx, event) => {
          events.push(...[event].flat());
        }),
    );

    expect(again).toMatchObject({ status: "unchanged", entityId });
    const [link] = await linksOf(itemId);
    expect(link).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: renamed.eTag,
      remoteCtag: null,
      webUrl: `https://${SHAREPOINT_HOST}/sites/litigation/${encodeURIComponent(renamed.name)}`,
      seenEtag: null,
      seenAt: null,
      remoteContentHash: sha256Hex(file.bytes),
    });
    expect(
      events
        .filter(
          ({ metadata }) =>
            metadata?.["operation"] === "sharepoint_link_status_changed",
        )
        .map(({ metadata }) => [metadata?.["from"], metadata?.["to"]]),
    ).toEqual([
      [
        SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        SHAREPOINT_FILE_LINK_STATUS.inSync,
      ],
    ]);

    // A re-import that finds nothing new writes nothing.
    const generation = link?.generation;
    await withFakeDrive(drive, async () => await importItem(itemId));
    expect((await linksOf(itemId)).at(0)?.generation).toBe(generation);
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

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" &&
  databaseUrl !== undefined;

type GatedSession = ReturnType<GatedTestClientScope["openClient"]>;

/** A matter with one owner and a file property, on a real Postgres. */
const seedGatedMatter = async (adminDb: GatedSession["db"]) => {
  const suffix = Bun.randomUUIDv7().replaceAll("-", "");
  const matter = {
    organizationId: mintAuthProviderId<"organization">(),
    workspaceId: createSafeId<"workspace">(),
    userId: mintAuthProviderId<"user">(),
  };
  await adminDb.insert(organization).values({
    id: matter.organizationId,
    name: "Berger & Lindqvist",
    slug: `berger-lindqvist-${suffix}`,
    createdAt: new Date("2026-11-30T08:00:00Z"),
  });
  await recordNewOrganizationAccessState(adminDb, {
    organizationId: matter.organizationId,
    now: new Date("2026-11-30T08:00:00Z"),
  });
  await adminDb.insert(user).values({
    id: matter.userId,
    name: "Maja Lindqvist",
    email: `maja.lindqvist-${suffix}@berger-lindqvist.test`,
    emailVerified: true,
  });
  await adminDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId: matter.organizationId,
    userId: matter.userId,
    role: "owner",
    createdAt: new Date("2026-11-30T08:00:00Z"),
  });
  await adminDb.insert(workspaces).values({
    id: matter.workspaceId,
    organizationId: matter.organizationId,
    name: "Halvorsen lease dispute",
    reference: `HL-${suffix.slice(0, 8)}`,
  });
  await adminDb
    .insert(workspaceMembers)
    .values({ workspaceId: matter.workspaceId, userId: matter.userId });
  await adminDb.insert(properties).values({
    id: createSafeId<"property">(),
    workspaceId: matter.workspaceId,
    name: "Documents",
    status: "fresh",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
  });
  const cleanUp = async () => {
    await deleteOrganizationsForTest(adminDb, [matter.organizationId]);
    await adminDb.delete(user).where(eq(user.id, matter.userId));
  };
  return { matter, cleanUp };
};

const gatedTarget = (
  session: GatedSession,
  matter: Awaited<ReturnType<typeof seedGatedMatter>>["matter"],
  recorder: AuditRecorder,
) =>
  ({
    safeDb: createSafeDb(
      markRlsDatabase(session.db),
      [matter.workspaceId],
      matter.organizationId,
      matter.userId,
    ),
    scopedDb: createScopedDb(
      markRlsDatabase(session.db),
      [matter.workspaceId],
      matter.organizationId,
      matter.userId,
    ),
    organizationId: matter.organizationId,
    workspaceId: matter.workspaceId,
    workspace: { id: matter.workspaceId, status: "active" },
    userId: matter.userId,
    memberRole: sessionMemberRole("owner"),
    recordAuditEvent: recorder,
    parentId: null,
    mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
  }) as const;

describe.skipIf(!runPostgresTests)(
  "importing one SharePoint file from two sessions at once (postgres)",
  () => {
    test("the second session waits on the first's document, then converges on it", async () => {
      await withGatedTestClients(
        databaseUrl ?? panic("Postgres tests need DATABASE_URL"),
        async (scope) => {
          const { db: adminDb } = scope.openClient({ max: 1 });
          const [firstSession, secondSession] = [
            scope.openClient({ max: 1 }),
            scope.openClient({ max: 1 }),
          ];
          const { matter, cleanUp } = await seedGatedMatter(adminDb);
          try {
            const [firstPid, secondPid] = await Promise.all(
              [firstSession, secondSession].map(
                async (session) =>
                  (
                    await session.db
                      .select({ pid: sql<number>`pg_backend_pid()` })
                      .from(sql`(SELECT 1) AS backend_identity`)
                  ).at(0)?.pid ?? panic("Backend identity missing"),
              ),
            );
            const recorded = createBackgroundAuditRecorder({
              organizationId: matter.organizationId,
              workspaceId: matter.workspaceId,
              userId: matter.userId,
              execution: {
                performer: { type: "user", id: matter.userId },
                trigger: { type: "direct" },
              },
            });
            // The first import's document creation pauses inside its
            // transaction, after the document rows and before its link.
            const creating = Promise.withResolvers<undefined>();
            const release = Promise.withResolvers<undefined>();
            const pausingRecorder: AuditRecorder = async (tx, event) => {
              await recorded(tx, event);
              if (
                !Array.isArray(event) &&
                event.action === AUDIT_ACTION.CREATE &&
                event.resourceType === AUDIT_RESOURCE_TYPE.ENTITY
              ) {
                creating.resolve(undefined);
                await release.promise;
              }
            };
            const importAs = async (
              session: GatedSession,
              recorder: AuditRecorder,
            ) =>
              (
                await importSharepointFile({
                  accessToken,
                  ref: { driveId: DRIVE_ID, itemId },
                  target: gatedTarget(session, matter, recorder),
                })
              ).unwrap();
            const itemId = "01COUNTERCLAIM";
            const drive: FakeDrive = {
              files: new Map([
                [
                  itemId,
                  {
                    name: "Counterclaim.txt",
                    eTag: '"{F7},1"',
                    bytes: textBytes("Counterclaim, Halvorsen v. Strand\n"),
                  },
                ],
              ]),
            };

            const results = await withFakeDrive(drive, async () => {
              const first = importAs(firstSession, pausingRecorder);
              // A first import that ends without creating a document never
              // signals; its own outcome ends the wait.
              await Promise.race([creating.promise, first]);
              // The first session holds its creating transaction open, so
              // the second finds no link and must wait on that transaction.
              const second = importAs(secondSession, recorded);
              try {
                await waitForExternalState({
                  description:
                    "the second import waits on the first import's transaction",
                  read: async () =>
                    (
                      await adminDb
                        .select({
                          blocked: sql<boolean>`${firstPid} = ANY(pg_blocking_pids(${secondPid}))`,
                        })
                        .from(sql`(SELECT 1) AS lock_observation`)
                    ).at(0)?.blocked === true,
                });
              } finally {
                // Neither session holds a lock when the fixture is deleted.
                release.resolve(undefined);
                await Promise.allSettled([first, second]);
              }
              return [await first, await second] as const;
            });

            expect(results.map(({ status }) => status)).toEqual([
              "created",
              "unchanged",
            ]);
            const winner = entityIdOf(results[0]);
            expect(entityIdOf(results[1])).toBe(winner);
            const sourced = await adminDb
              .selectDistinct({ entityId: entityVersions.entityId })
              .from(entityVersions)
              .where(
                and(
                  eq(entityVersions.workspaceId, matter.workspaceId),
                  sql`${entityVersions.source} @> ${JSON.stringify({ kind: "sharepoint", driveId: DRIVE_ID, itemId })}::text::jsonb`,
                ),
              );
            expect(sourced.map(({ entityId }) => entityId)).toEqual([winner]);
            // Read as the matter's owner: the table forces row security
            // with no owner policy, so the fixture's owner login sees none.
            expect(
              await createScopedDb(
                markRlsDatabase(scope.openClient({ max: 1 }).db),
                [matter.workspaceId],
                matter.organizationId,
                matter.userId,
              )(
                async (tx) =>
                  await tx
                    .select({ entityId: sharepointFileLinks.entityId })
                    .from(sharepointFileLinks)
                    .where(
                      eq(sharepointFileLinks.workspaceId, matter.workspaceId),
                    ),
              ),
            ).toEqual([{ entityId: winner }]);
            // Both imports wrote their bytes; the rolled-back one was reclaimed.
            expect(
              s3.requests.filter(({ method }) => method === "PUT"),
            ).toHaveLength(2);
            expect(
              s3.requests.filter(({ method }) => method === "DELETE"),
            ).toHaveLength(1);
          } finally {
            await cleanUp();
          }
        },
      );
    });
  },
);

describe.skipIf(!runPostgresTests)(
  "SharePoint sync across database sessions",
  () => {
    for (const phase of ["upload", "read-back", "settled"] as const) {
      test(`refresh at ${phase} preserves the latest save and a subsequent remote edit`, async () => {
        await withGatedTestClients(
          databaseUrl ?? panic("Postgres tests need DATABASE_URL"),
          async (scope) => {
            const { matter, cleanUp } = await seedGatedMatter(
              scope.openClient({ max: 1 }).db,
            );
            try {
              const recorder = createBackgroundAuditRecorder({
                ...matter,
                execution: {
                  performer: { type: "user", id: matter.userId },
                  trigger: { type: "direct" },
                },
              });
              const target = gatedTarget(
                scope.openClient({ max: 1 }),
                matter,
                recorder,
              );
              const reader = gatedTarget(
                scope.openClient({ max: 1 }),
                matter,
                recorder,
              );
              const graph = createFakeGraph();
              const itemId = "01LEASE";
              const ref = { driveId: DRIVE_ID, itemId };
              graph.put(DRIVE_ID, itemId, {
                eTag: '"original"',
                cTag: '"content"',
              });
              graph.rewriteUploads(DRIVE_ID, itemId);
              const now = new Date("2026-11-30T09:00:00Z");
              let duringUpload: (() => Promise<void>) | undefined;
              await withTestFetchInterceptor(
                async (input, init) => {
                  const url = new URL(
                    input instanceof Request ? input.url : input,
                  );
                  if (duringUpload && url.pathname.startsWith("/upload/")) {
                    const run = duringUpload;
                    duringUpload = undefined;
                    await run();
                  }
                  return await graph.fetch(input, init);
                },
                async () => {
                  const entityId = entityIdOf(
                    (
                      await importSharepointFile({
                        accessToken,
                        ref,
                        target: {
                          ...target,
                          mode: SHAREPOINT_FILE_LINK_MODE.synced,
                        },
                      })
                    ).unwrap(),
                  );
                  const document = {
                    entityId,
                    workspaceId: matter.workspaceId,
                  };
                  const save = async (text: string) => {
                    const bytes = Buffer.from(text);
                    const saved = (
                      await createEntityVersionFromBuffer({
                        ...matter,
                        entityId,
                        safeDb: reader.safeDb,
                        recordAuditEvent: recorder,
                        authority: CALLER_AUTHORIZED,
                        buffer: Buffer.from(bytes),
                        fileName: "lease.txt",
                        mimeType: "text/plain",
                        encryption: serverBuiltFileEncryption(),
                        source: null,
                        writePolicy: { type: "replace-current-file" },
                      })
                    ).unwrap();
                    return { id: saved.entityVersionId, bytes };
                  };
                  const read = async () =>
                    (
                      await reader.safeDb(
                        async (tx) => await readDocumentLink(tx, document),
                      )
                    ).unwrap() ?? panic("Missing link");
                  const refresh = async () =>
                    (
                      await pullLink({
                        accessToken,
                        link: await read(),
                        writer: { ...reader, authority: CALLER_AUTHORIZED },
                        trigger: { type: "refresh" },
                        now,
                      })
                    ).unwrap().type;
                  const version = await save("first local draft");
                  const checks: string[] = [];
                  const overlap = async () => {
                    await save("newer local draft");
                    checks.push(await refresh());
                  };
                  if (phase === "upload") {
                    duringUpload = overlap;
                  } else if (phase === "read-back") {
                    graph.afterNextCommit(() =>
                      graph.beforeNextDownload(overlap),
                    );
                  }
                  const link =
                    (
                      await target.safeDb(
                        async (tx) => await readPushableLink(tx, document),
                      )
                    ).unwrap() ?? panic("Missing push link");
                  const pushed = (
                    await pushLinkedDocument({
                      accessToken,
                      link:
                        syncedPushableLink(link) ??
                        panic("Expected synced link"),
                      version,
                      writer: target,
                      recognise: recognisePushConservatively,
                      now,
                    })
                  ).unwrap();
                  expect(pushed.type).toBe("pushed");
                  const settled = await read();
                  expect(settled.syncedVersionId).toBe(version.id);
                  expect(settled.remoteContentHash).toBe(
                    sha256Hex(graph.item(DRIVE_ID, itemId).bytes),
                  );
                  if (phase === "settled") {
                    await overlap();
                  }
                  expect(checks).toEqual([
                    phase === "upload" ? "superseded" : "in_sync",
                  ]);
                  expect(await refresh()).toBe("in_sync");
                  graph.put(DRIVE_ID, itemId, {
                    eTag: '"external"',
                    cTag: '"new-content"',
                  });
                  expect(await refresh()).toBe("pulled");
                  expect(await refresh()).toBe("in_sync");
                  expect((await read()).remoteEtag).toBe('"external"');
                },
              );
            } finally {
              await cleanUp();
            }
          },
        );
      });
    }
  },
);
