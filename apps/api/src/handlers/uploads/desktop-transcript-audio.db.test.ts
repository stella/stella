import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import {
  entities,
  fields,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import { makeM4aAudioBytes } from "@/api/handlers/dictation/audio-fixtures.test-helper";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
import { createFileKey } from "@/api/lib/files/utils";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import {
  claimFixtureDeviceProof,
  createDesktopDeviceSigner,
} from "@/api/tests/helpers/desktop-device-proof";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  connectOwner,
  disconnectOwner,
} from "@/api/tests/helpers/owner-connection";
import { serveForTest, type TestServer } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import presignUpload from "./create";
import { createDesktopDictationTranscriptAudioEndpoint } from "./desktop-transcript-audio";

const testState = createTestState({ file: import.meta.path, config: env });
const FILE_NAME = "Memo to file.m4a";
const MIME_TYPE = "audio/mp4";

let ids: ReturnType<typeof createTestIds>;
let database: TestDatabase;
let store: FakeS3;
let server: TestServer | undefined;

// timeout: migrates and seeds the shared test database on a first run.
testState.beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  store = startFakeS3();
  connectOwner(null);
});

afterEach(async () => {
  disconnectOwner();
  store.stop();
  await server?.stop();
  server = undefined;
});

afterAll(async () => {
  await releaseTestDb();
});

type Uploaded = {
  matterId?: SafeId<"workspace">;
  parentId?: SafeId<"entity">;
  purpose?: "entity_create" | "entity_version";
  userId?: SafeId<"user">;
};

/** A recording reserved and stored as the desktop does it. */
const uploadRecording = async ({
  matterId = ids.wsA1,
  parentId,
  purpose = "entity_create",
  userId = ids.userA1,
}: Uploaded = {}) => {
  const bytes = makeM4aAudioBytes();
  const file = {
    mimeType: MIME_TYPE,
    name: FILE_NAME,
    sha256Hex: sha256Hex(bytes),
    size: bytes.byteLength,
  };
  const grant = await presignUpload.handler(
    createTestHandlerContext<Parameters<typeof presignUpload.handler>[0]>({
      audit: async () => undefined,
      body:
        purpose === "entity_create"
          ? { ...file, parentId, propertyId: ids.filePropertyA1, purpose }
          : { ...file, entityId: ids.entityA1, purpose },
      safeDb: createSafeDb(database, [matterId], ids.orgA, userId),
      scopedDb: createScopedDb(database, [matterId], ids.orgA, userId),
      session: { activeOrganizationId: ids.orgA },
      user: { id: userId },
      workspaceId: matterId,
    }),
  );
  if (!("uploadId" in grant)) {
    return panic("The upload was refused", grant);
  }
  const put = await fetch(grant.url, {
    body: bytes,
    headers: grant.headers,
    method: "PUT",
  });
  expect(put.status).toBe(200);
  return grant.uploadId;
};

type Caller = { emailVerified?: boolean; readOnly?: boolean };

/** The endpoint for member A1's linked desktop, let into matter A1 only. */
const desktopOf = async ({
  emailVerified = true,
  readOnly = false,
}: Caller = {}) => {
  const credential = "desktop-recording-fixture";
  const device = await createDesktopDeviceSigner();
  type Options = NonNullable<
    Parameters<typeof createDesktopDictationTranscriptAudioEndpoint>[0]
  >;
  const endpoint = createDesktopDictationTranscriptAudioEndpoint({
    authorizeAccount: asTestRaw<NonNullable<Options["authorizeAccount"]>>(
      async (request: Request) =>
        Result.ok({
          consumedProof: await claimFixtureDeviceProof({
            credential,
            deviceJkt: device.deviceJkt,
            keyId: "linked-desktop",
            request: await device.signRequest({ credential, request }),
          }),
          featureAccessSnapshot: buildFeatureAccessSnapshot({
            enrolments: [],
            identity: { email: "member@example.test", emailVerified },
            organizationId: ids.orgA,
            userId: ids.userA1,
          }),
          keyId: "linked-desktop",
          memberRole: readOnly
            ? authorizedMemberRole({
                credential: {
                  permissions: { workspace: ["read"] },
                  type: "attenuated",
                },
                role: "member",
              })
            : sessionMemberRole("member"),
          organizationId: ids.orgA,
          scopedDb: createScopedDb(database, [ids.wsA1], ids.orgA, ids.userA1),
          userId: ids.userA1,
        }),
    ),
  });
  await server?.stop();
  const running = serveForTest(
    createHttpApp({
      middleware: [errorBoundary],
      routes: routes({ "/audio": { POST: endpoint } }),
    }),
  );
  server = running;
  return async (body: Record<string, string>) => {
    const response = await running.fetch(
      new Request("http://localhost/audio", {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    const answer: unknown = await response.json();
    return { answer, status: response.status };
  };
};

const recordings = async () =>
  await database
    .select({
      content: fields.content,
      createdBy: entities.createdBy,
      kind: entities.kind,
      workspaceId: entities.workspaceId,
    })
    .from(entities)
    .leftJoin(fields, eq(fields.entityVersionId, entities.currentVersionId))
    .where(eq(entities.name, FILE_NAME));

test("the desktop files the recording it uploaded as a document of the matter, once", async () => {
  const uploadId = await uploadRecording();
  const finalize = await desktopOf();
  const body = { matterId: ids.wsA1, uploadId };

  expect(await finalize(body)).toEqual({
    answer: { fileName: FILE_NAME },
    status: 200,
  });
  expect(await finalize(body)).toEqual({
    answer: { fileName: FILE_NAME },
    status: 200,
  });

  const [recording, ...others] = await recordings();
  expect(others).toEqual([]);
  expect(recording).toMatchObject({
    content: { fileName: FILE_NAME, mimeType: MIME_TYPE, type: "file" },
    createdBy: ids.userA1,
    kind: "document",
    workspaceId: ids.wsA1,
  });
  // The document's file is the recording, not a key nothing is stored under.
  if (recording?.content?.type !== "file") {
    panic("The recording has no file");
  }
  const key = createFileKey({
    fileId: recording.content.id,
    mimeType: MIME_TYPE,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
  });
  const stored = store.objects.get(`${envBase.S3_BUCKET}/${key}`);
  expect(stored && sha256Hex(stored.bytes)).toBe(
    sha256Hex(makeM4aAudioBytes()),
  );
});

test("a recording uploaded again into its folder is answered with the document there, and filed in another folder", async () => {
  const newFolder = async (name: string) => {
    const id = createSafeId<"entity">();
    await database
      .insert(entities)
      .values({ id, kind: "folder", name, workspaceId: ids.wsA1 });
    return id;
  };
  const folderId = await newFolder("Memo to file");
  const finalize = await desktopOf();
  const fileInto = async (parentId: SafeId<"entity">) =>
    await finalize({
      matterId: ids.wsA1,
      uploadId: await uploadRecording({ parentId }),
    });
  const recordingsIn = async (parentId: SafeId<"entity">) =>
    await database
      .select({ name: entities.name })
      .from(entities)
      .where(eq(entities.parentId, parentId));

  expect((await fileInto(folderId)).status).toBe(200);
  await database
    .update(entities)
    .set({ name: "Expert.m4a" })
    .where(eq(entities.parentId, folderId));

  expect(await fileInto(folderId)).toEqual({
    answer: { fileName: "Expert.m4a" },
    status: 200,
  });
  expect(await recordingsIn(folderId)).toEqual([{ name: "Expert.m4a" }]);

  const otherFolderId = await newFolder("Memo to file (2)");
  expect((await fileInto(otherFolderId)).status).toBe(200);
  expect(await recordingsIn(otherFolderId)).toEqual([{ name: FILE_NAME }]);
});

type Refusal = {
  asked: string;
  caller?: Caller;
  matterId?: () => SafeId<"workspace">;
  /** What happened between the upload and the request. */
  meanwhile?: () => Promise<unknown>;
  message: string;
  status: number;
  uploaded?: () => Uploaded;
};

const REFUSALS: Refusal[] = [
  {
    asked: "a member who may only read the matter",
    caller: { readOnly: true },
    message: "Forbidden",
    status: 403,
  },
  {
    asked: "an account whose email is unverified, so without dictation",
    caller: { emailVerified: false },
    message: "Recording transcription is unavailable",
    status: 403,
  },
  {
    asked: "an upload that would replace a document",
    message: "Upload not found",
    status: 404,
    uploaded: () => ({ purpose: "entity_version" }),
  },
  {
    asked: "a colleague's upload to the same matter",
    message: "Upload not found",
    status: 404,
    uploaded: () => ({ userId: ids.userA2 }),
  },
  {
    asked: "a matter the member's session does not reach",
    matterId: () => ids.wsB1,
    message: "Matter not found or not accessible",
    status: 404,
  },
  {
    asked: "a matter that was archived after the upload",
    meanwhile: async () =>
      await database
        .update(workspaces)
        .set({ status: "archived" })
        .where(eq(workspaces.id, ids.wsA1)),
    message: "The document's matter is archived or unavailable",
    status: 409,
  },
];

describe("nothing is filed for", () => {
  test.each(REFUSALS)(
    "$asked",
    async ({ caller, matterId, meanwhile, message, status, uploaded }) => {
      await database.insert(workspaceMembers).values({
        id: createSafeId<"workspaceMember">(),
        userId: ids.userA2,
        workspaceId: ids.wsA1,
      });
      const uploadId = await uploadRecording(uploaded?.());
      await meanwhile?.();
      const finalize = await desktopOf(caller);
      const sent = store.requests.length;

      const { changes, result } = await changedRows(database, {
        act: async () =>
          await finalize({ matterId: matterId?.() ?? ids.wsA1, uploadId }),
      });

      expect(result).toMatchObject({ answer: { message }, status });
      expect(changes).toEqual({});
      expect(store.requests).toHaveLength(sent);
    },
  );

  test("a request that names no upload", async () => {
    const finalize = await desktopOf();

    expect((await finalize({ matterId: ids.wsA1 })).status).toBe(422);
  });
});
