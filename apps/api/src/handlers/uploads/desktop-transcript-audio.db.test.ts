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

import { entities } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { makeM4aAudioBytes } from "@/api/handlers/dictation/audio-fixtures.test-helper";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import type { SafeId } from "@/api/lib/branded-types";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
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
  purpose?: "entity_create" | "entity_version";
  userId?: SafeId<"user">;
};

/** A recording reserved and stored as the desktop does it. */
const uploadRecording = async ({
  matterId = ids.wsA1,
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
          ? { ...file, propertyId: ids.filePropertyA1, purpose }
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

/** The endpoint for member A1's linked desktop, which is on matter A1 only. */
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
      createdBy: entities.createdBy,
      workspaceId: entities.workspaceId,
    })
    .from(entities)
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

  expect(await recordings()).toEqual([
    { createdBy: ids.userA1, workspaceId: ids.wsA1 },
  ]);
});

type Refusal = {
  asked: string;
  caller?: Caller;
  matterId?: () => SafeId<"workspace">;
  status: number;
  uploaded?: () => Uploaded;
};

const REFUSALS: Refusal[] = [
  {
    asked: "a member who may only read the matter",
    caller: { readOnly: true },
    status: 403,
  },
  {
    asked: "an account whose email is unverified, so without dictation",
    caller: { emailVerified: false },
    status: 403,
  },
  {
    asked: "an upload that would replace a document",
    status: 404,
    uploaded: () => ({ purpose: "entity_version" }),
  },
  {
    asked: "a colleague's upload",
    status: 404,
    uploaded: () => ({ userId: ids.userA2 }),
  },
  {
    asked: "a matter the member is not on",
    matterId: () => ids.wsB1,
    status: 404,
  },
];

describe("nothing is filed for", () => {
  test.each(REFUSALS)(
    "$asked",
    async ({ caller, matterId, status, uploaded }) => {
      const uploadId = await uploadRecording(uploaded?.());
      const finalize = await desktopOf(caller);
      const sent = store.requests.length;

      const { changes, result } = await changedRows(database, {
        act: async () =>
          await finalize({ matterId: matterId?.() ?? ids.wsA1, uploadId }),
      });

      expect(result.status).toBe(status);
      expect(changes).toEqual({});
      expect(store.requests).toHaveLength(sent);
    },
  );

  test("a request that names no upload", async () => {
    const finalize = await desktopOf();

    expect((await finalize({ matterId: ids.wsA1 })).status).toBe(422);
  });
});
