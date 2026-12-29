import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { UPLOAD_DOCUMENT_MAX_BYTES } from "@stll/api-contract/limits";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { docxToMarkdown } from "@stll/folio-core/server";
import { sha256Hex } from "@stll/sha256/node";

import {
  auditLogs,
  entities,
  fields,
  pendingUploads,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readDesktopTranscriptMatter } from "@/api/lib/dictation/desktop-transcript-access";
import { createEntityFromBufferWithId } from "@/api/lib/entities/create-from-buffer";
import type { CreateEntityFromBufferDependencies } from "@/api/lib/entities/create-from-buffer";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
import { createFileKey } from "@/api/lib/files/utils";
import { LIMITS } from "@/api/lib/limits";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { requestNativeExtractionRun } from "@/api/lib/search/process-extraction";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import {
  claimFixtureDeviceProof,
  createDesktopDeviceSigner,
} from "@/api/tests/helpers/desktop-device-proof";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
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
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createDesktopDictationTranscriptEndpoint } from "./desktop-transcript";

type Options = NonNullable<
  Parameters<typeof createDesktopDictationTranscriptEndpoint>[0]
>;

const TITLE = "Diktát – odpověď na mail";
const PARAGRAPHS = [
  { startMs: 0, text: "Memo to file in Novák versus Stavby Praha." },
  { startMs: 102_000, text: "They propose a joint expert." },
];
const FOLDER = {
  transcriptName: "Diktát – odpověď na mail – přepis",
  cleanedName: "Diktát – odpověď na mail – upravený text",
  instructionsLabel: "Pokyny k diktátu:",
};
const CLEANED = {
  markdown: "## Odpověď\n\nDobrý den, **děkuji** za *zprávu*.",
  instructions: ["Udělej z toho e-mail."],
};
const RECORDING = new TextEncoder().encode("recorded speech");
const AUDIO = {
  name: "Diktát – odpověď na mail.m4a",
  mimeType: "audio/mp4",
  size: RECORDING.byteLength,
  sha256Hex: sha256Hex(RECORDING),
};

let database: TestDatabase;
let ids: TestIds;
let store: FakeS3;
let servers: TestServer[] = [];

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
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
  await Promise.all(servers.map(async (server) => await server.stop()));
  servers = [];
});

afterAll(async () => {
  await releaseTestDb();
});

const dependencies: CreateEntityFromBufferDependencies = {
  broadcastWorkspaceResourceUpdated: () => undefined,
  enqueueEntitySearchRepairs,
  enqueueImageThumbnailOrMarkFailed: async () => await Promise.resolve(),
  enqueuePdfDerivativeOrMarkFailed: async () => await Promise.resolve(),
  flushEntitySearchRepairs: async () =>
    await Promise.resolve({ failed: 0, repaired: 0 }),
  processExtraction: async () => await Promise.resolve(),
  requestNativeExtractionRun,
};

type Desktop = {
  emailVerified?: boolean;
  matters?: SafeId<"workspace">[];
  readMatter?: typeof readDesktopTranscriptMatter;
  readOnly?: boolean;
  userId?: SafeId<"user">;
};

/** Saves from a linked desktop: member A1's, which sees only matter A1,
 *  unless the test says otherwise. */
const save = async (
  body: Record<string, unknown>,
  {
    emailVerified = true,
    matters = [ids.wsA1],
    readMatter = readDesktopTranscriptMatter,
    readOnly = false,
    userId = ids.userA1,
  }: Desktop = {},
) => {
  const credential = "desktop-transcript-fixture";
  const device = await createDesktopDeviceSigner();
  const endpoint = createDesktopDictationTranscriptEndpoint({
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
            userId,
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
          scopedDb: createScopedDb(database, matters, ids.orgA, userId),
          userId,
        }),
    ),
    createEntity: async (input) =>
      await createEntityFromBufferWithId({ ...input, dependencies }),
    readMatter,
  });
  const running = serveForTest(
    createHttpApp({
      middleware: [errorBoundary],
      routes: routes({ "/transcripts": { POST: endpoint } }),
    }),
  );
  servers.push(running);
  const response = await running.fetch(
    new Request("http://localhost/transcripts", {
      body: JSON.stringify({
        matterId: ids.wsA1,
        paragraphs: PARAGRAPHS,
        title: TITLE,
        ...body,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
  );
  const answer: unknown = await response.json();
  return { answer, status: response.status };
};

const folderNamed = async (name: string): Promise<SafeId<"entity">> =>
  (
    await database
      .select({ id: entities.id })
      .from(entities)
      .where(
        and(
          eq(entities.workspaceId, ids.wsA1),
          eq(entities.kind, "folder"),
          eq(entities.name, name),
        ),
      )
  ).at(0)?.id ?? panic(`The matter holds no folder ${name}`);

/** A Word document of the matter with its text, read from the file storage. */
const documentNamed = async (name: string) => {
  const { content, ...document } =
    (
      await database
        .select({
          content: fields.content,
          createdBy: entities.createdBy,
          id: entities.id,
          parentId: entities.parentId,
        })
        .from(entities)
        .innerJoin(
          fields,
          eq(fields.entityVersionId, entities.currentVersionId),
        )
        .where(and(eq(entities.workspaceId, ids.wsA1), eq(entities.name, name)))
    ).at(0) ?? panic(`The matter holds no document ${name}`);
  if (content.type !== "file") {
    return panic(`${name} holds no file`);
  }
  expect(content.mimeType).toBe(DOCX_MIME_TYPE);
  const key = createFileKey({
    fileId: content.id,
    mimeType: content.mimeType,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
  });
  const object =
    store.objects.get(`${envBase.S3_BUCKET}/${key}`) ??
    panic(`The file of ${name} is not stored`);
  expect(content.sha256Hex).toBe(sha256Hex(object.bytes));
  return { ...document, text: await docxToMarkdown(object.bytes) };
};

const documentCount = async () =>
  await database.$count(
    entities,
    and(eq(entities.workspaceId, ids.wsA1), eq(entities.kind, "document")),
  );

const archiveMatter = async () => {
  await database
    .update(workspaces)
    .set({ status: WORKSPACE_STATUS.archived })
    .where(eq(workspaces.id, ids.wsA1));
};

test("an older desktop's transcript is stored at the matter's root", async () => {
  const before = await documentCount();

  expect(await save({})).toEqual({
    answer: { fileName: `${TITLE}.docx` },
    status: 200,
  });

  const document = await documentNamed(`${TITLE}.docx`);
  expect(document).toMatchObject({ createdBy: ids.userA1, parentId: null });
  for (const { text } of PARAGRAPHS) {
    expect(document.text).toContain(text);
  }
  expect(await documentCount()).toBe(before + 1);
});

const uploadAnswerSchema = v.object({
  audio: v.object({
    headers: v.record(v.string(), v.string()),
    status: v.literal("upload"),
    uploadId: v.string(),
    url: v.string(),
  }),
});

test("a new folder holds the transcript and the cleaned-up text and takes the recording", async () => {
  await database.insert(entities).values({
    id: createSafeId<"entity">(),
    kind: "folder",
    name: TITLE,
    workspaceId: ids.wsA1,
  });

  const { answer, status } = await save({
    audio: AUDIO,
    cleaned: CLEANED,
    folder: FOLDER,
  });

  expect(status).toBe(200);
  expect(answer).toMatchObject({
    fileName: `${FOLDER.transcriptName}.docx`,
    folderName: `${TITLE} (2)`,
    files: [
      { kind: "transcript", fileName: `${FOLDER.transcriptName}.docx` },
      { kind: "cleaned", fileName: `${FOLDER.cleanedName}.docx` },
    ],
  });
  expect(answer).not.toHaveProperty("notFiled");

  const folderId = await folderNamed(`${TITLE} (2)`);
  const transcript = await documentNamed(`${FOLDER.transcriptName}.docx`);
  const cleaned = await documentNamed(`${FOLDER.cleanedName}.docx`);
  expect([transcript.parentId, cleaned.parentId]).toEqual([folderId, folderId]);
  expect(transcript.text).toContain("They propose a joint expert.");
  expect(cleaned.text).toContain("Udělej z toho e-mail.");
  expect(cleaned.text).toContain("Dobrý den, **děkuji**");

  const history = await database
    .select({ id: auditLogs.resourceId, userId: auditLogs.userId })
    .from(auditLogs)
    .where(
      inArray(auditLogs.resourceId, [folderId, transcript.id, cleaned.id]),
    );
  expect(history.map(({ id }) => id).toSorted()).toEqual(
    [folderId, transcript.id, cleaned.id].toSorted(),
  );
  expect(new Set(history.map(({ userId }) => userId))).toEqual(
    new Set([ids.userA1]),
  );

  const { audio } = v.parse(uploadAnswerSchema, answer);
  const put = await fetch(audio.url, {
    body: RECORDING,
    headers: audio.headers,
    method: "PUT",
  });
  expect(put.status).toBe(200);
  expect(
    await database
      .select({
        id: pendingUploads.id,
        purposeData: pendingUploads.purposeData,
      })
      .from(pendingUploads)
      .where(
        and(
          eq(pendingUploads.workspaceId, ids.wsA1),
          eq(pendingUploads.declaredName, AUDIO.name),
        ),
      ),
  ).toMatchObject([
    { id: audio.uploadId, purposeData: { parentId: folderId } },
  ]);
});

/** Leaves room for this many more entries in the matter. */
const leaveRoomFor = async (places: number) => {
  await database
    .delete(pendingUploads)
    .where(eq(pendingUploads.workspaceId, ids.wsA1));
  const used = await database.$count(
    entities,
    eq(entities.workspaceId, ids.wsA1),
  );
  await database.execute(
    sql`INSERT INTO entities (id, workspace_id, name) SELECT gen_random_uuid(), ${ids.wsA1}, 'Filler' FROM generate_series(1, ${LIMITS.entitiesCount - used - places})`,
  );
};

test("a recording too large for a matter is named and takes no place in it", async () => {
  await leaveRoomFor(2);

  const { answer, status } = await save({
    audio: { ...AUDIO, size: UPLOAD_DOCUMENT_MAX_BYTES + 1 },
    folder: FOLDER,
  });

  expect(status).toBe(200);
  expect(answer).toMatchObject({
    audio: { status: "too_large", maxBytes: UPLOAD_DOCUMENT_MAX_BYTES },
  });
  expect((await documentNamed(`${FOLDER.transcriptName}.docx`)).parentId).toBe(
    await folderNamed(TITLE),
  );
});

test("a matter without room for everything the desktop files takes none of it", async () => {
  await leaveRoomFor(3);

  const { changes, result } = await changedRows(database, {
    act: async () =>
      await save({ audio: AUDIO, cleaned: CLEANED, folder: FOLDER }),
  });

  expect(result).toMatchObject({
    answer: { code: "transcript_matter_entity_limit_reached" },
    status: 409,
  });
  expect(changes).toEqual({});
  expect(store.requests).toEqual([]);
});

/** A save whose transcript is on its way, so what is set next meets the
 *  cleaned-up text's file. */
const saveUpToTranscript = async () => {
  const transcript = store.holdNext({ keyIncludes: ids.wsA1, method: "PUT" });
  const saving = save({ audio: AUDIO, cleaned: CLEANED, folder: FOLDER });
  await transcript.reached;
  return { saving, transcript };
};

test("cleaned-up text whose file cannot be stored is named, and the rest stands", async () => {
  const { saving, transcript } = await saveUpToTranscript();
  store.failNext({
    code: "AccessDenied",
    keyIncludes: ids.wsA1,
    method: "PUT",
    status: 403,
  });
  transcript.release();
  const { answer, status } = await saving;

  expect(status).toBe(200);
  expect(answer).toMatchObject({
    audio: { status: "upload" },
    files: [{ kind: "transcript", fileName: `${FOLDER.transcriptName}.docx` }],
    notFiled: [
      { kind: "cleaned", message: "The cleaned-up text could not be filed." },
    ],
  });
  expect((await documentNamed(`${FOLDER.transcriptName}.docx`)).parentId).toBe(
    await folderNamed(TITLE),
  );
  expect(store.objects.size).toBe(1);
});

test("cleaned-up text the matter refuses is left out with the reason, and the transcript stands", async () => {
  const { saving, transcript } = await saveUpToTranscript();
  const cleaned = store.holdNext({ keyIncludes: ids.wsA1, method: "PUT" });
  transcript.release();
  await cleaned.reached;
  await archiveMatter();
  cleaned.release();
  const { answer, status } = await saving;

  expect(status).toBe(200);
  expect(answer).toMatchObject({
    files: [{ kind: "transcript", fileName: `${FOLDER.transcriptName}.docx` }],
    notFiled: [
      {
        kind: "cleaned",
        message: "The document's matter is archived or unavailable",
      },
    ],
  });
  expect((await documentNamed(`${FOLDER.transcriptName}.docx`)).parentId).toBe(
    await folderNamed(TITLE),
  );
  expect(store.objects.size).toBe(1);
});

test("a transcript whose file cannot be stored leaves only the empty folder", async () => {
  const before = await documentCount();
  store.failNext({
    code: "AccessDenied",
    keyIncludes: ids.wsA1,
    method: "PUT",
    status: 403,
  });

  const { status } = await save({ cleaned: CLEANED, folder: FOLDER });

  expect(status).toBe(500);
  expect(await documentCount()).toBe(before);
  expect(store.objects.size).toBe(0);
  expect(
    await database.$count(
      entities,
      eq(entities.parentId, await folderNamed(TITLE)),
    ),
  ).toBe(0);
});

/** Everything the matters of the organization hold. */
const matterEntries = async () =>
  await database
    .select({
      id: entities.id,
      name: entities.name,
      parentId: entities.parentId,
    })
    .from(entities)
    .where(inArray(entities.workspaceId, [ids.wsA1, ids.wsA2]))
    .orderBy(entities.id);

const BOTH_TEXTS = { cleaned: CLEANED, folder: FOLDER };

test.each([
  { desktop: "a desktop", body: BOTH_TEXTS },
  { desktop: "an older desktop", body: {} },
])(
  "a save $desktop repeats finds what the first one filed, also in a full matter",
  async ({ body }) => {
    const first = await save(body);
    expect(first.status).toBe(200);
    await leaveRoomFor(0);
    const entries = await matterEntries();
    const requests = store.requests.length;

    expect(await save(body)).toEqual(first);

    expect(await matterEntries()).toEqual(entries);
    expect(store.requests).toHaveLength(requests);
  },
);

test("a repeated save gives the recording a fresh upload into the same folder", async () => {
  const first = await save({ ...BOTH_TEXTS, audio: AUDIO });
  const again = await save({ ...BOTH_TEXTS, audio: AUDIO });

  const { audio: firstUpload } = v.parse(uploadAnswerSchema, first.answer);
  const { audio: secondUpload } = v.parse(uploadAnswerSchema, again.answer);
  expect(secondUpload.uploadId).not.toBe(firstUpload.uploadId);
  const folderId = await folderNamed(TITLE);
  expect(
    await database
      .select({ purposeData: pendingUploads.purposeData })
      .from(pendingUploads)
      .where(
        inArray(pendingUploads.id, [
          toSafeId<"pendingUpload">(firstUpload.uploadId),
          toSafeId<"pendingUpload">(secondUpload.uploadId),
        ]),
      ),
  ).toMatchObject([
    { purposeData: { parentId: folderId } },
    { purposeData: { parentId: folderId } },
  ]);
});

test("a repeated save names what the member renamed and moved, and leaves it there", async () => {
  await save(BOTH_TEXTS);
  const transcript = await documentNamed(`${FOLDER.transcriptName}.docx`);
  await database
    .update(entities)
    .set({ name: "Znalec" })
    .where(eq(entities.id, await folderNamed(TITLE)));
  await database
    .update(entities)
    .set({ name: "Porada.docx", parentId: null })
    .where(eq(entities.id, transcript.id));
  const entries = await matterEntries();

  expect(await save(BOTH_TEXTS)).toEqual({
    answer: {
      fileName: "Porada.docx",
      folderName: "Znalec",
      files: [
        { kind: "transcript", fileName: "Porada.docx" },
        { kind: "cleaned", fileName: `${FOLDER.cleanedName}.docx` },
      ],
    },
    status: 200,
  });
  expect(await matterEntries()).toEqual(entries);
});

test("a repeated save files only what is missing: a text that failed, a document since deleted", async () => {
  const { saving, transcript } = await saveUpToTranscript();
  store.failNext({
    code: "AccessDenied",
    keyIncludes: ids.wsA1,
    method: "PUT",
    status: 403,
  });
  transcript.release();
  expect((await saving).answer).toHaveProperty("notFiled");
  const incomplete = await matterEntries();

  expect((await save(BOTH_TEXTS)).answer).not.toHaveProperty("notFiled");
  const complete = await matterEntries();
  expect(complete).toHaveLength(incomplete.length + 1);
  expect(complete).toEqual(expect.arrayContaining(incomplete));

  const filed = await documentNamed(`${FOLDER.transcriptName}.docx`);
  await database.delete(entities).where(eq(entities.id, filed.id));
  expect((await save(BOTH_TEXTS)).status).toBe(200);
  expect(await matterEntries()).toEqual(complete);
  expect((await documentNamed(`${FOLDER.transcriptName}.docx`)).text).toContain(
    "They propose a joint expert.",
  );
});

test("a save repeated while the first still runs leaves one folder with one of each document", async () => {
  const before = await matterEntries();
  const held = store.holdNext({ keyIncludes: ids.wsA1, method: "PUT" });
  const first = save(BOTH_TEXTS);
  await held.reached;
  const again = await save(BOTH_TEXTS);
  held.release();

  expect(again.status).toBe(200);
  expect(await first).toEqual(again);
  expect(await matterEntries()).toHaveLength(before.length + 3);
  // The file the first save stored too late is gone with it.
  expect(store.objects.size).toBe(2);
});

type OtherSave = {
  because: string;
  second: () => { body?: Record<string, unknown>; desktop?: Desktop };
};

const OTHER_SAVES: OtherSave[] = [
  {
    because: "another transcript",
    second: () => ({
      body: { paragraphs: [{ startMs: 0, text: "They propose an expert." }] },
    }),
  },
  {
    because: "another cleaned-up text",
    second: () => ({
      body: { cleaned: { ...CLEANED, markdown: "Dobrý den, souhlasím." } },
    }),
  },
  {
    because: "another member",
    second: () => ({
      desktop: { matters: [ids.wsA1], userId: ids.userA2 },
    }),
  },
  {
    because: "another matter",
    second: () => ({
      body: { matterId: ids.wsA2 },
      desktop: { matters: [ids.wsA2] },
    }),
  },
];

test.each(OTHER_SAVES)(
  "a save of $because is filed on its own",
  async ({ second }) => {
    await database.insert(properties).values({
      content: { type: "file", version: 1 },
      name: "File",
      status: "fresh",
      tool: { type: "manual-input", version: 1 },
      workspaceId: ids.wsA2,
    });
    const before = await matterEntries();
    expect((await save(BOTH_TEXTS)).status).toBe(200);
    const { body, desktop } = second();
    expect((await save({ ...BOTH_TEXTS, ...body }, desktop)).status).toBe(200);
    expect(await matterEntries()).toHaveLength(before.length + 6);
  },
);

test("a matter archived after the save was allowed receives nothing", async () => {
  const { changes, result } = await changedRows(database, {
    act: async () =>
      await save(
        { folder: FOLDER },
        {
          readMatter: async (...matter) => {
            const allowed = await readDesktopTranscriptMatter(...matter);
            await archiveMatter();
            return allowed;
          },
        },
      ),
    neighbors: [ids.wsA2],
  });

  expect(result.status).toBe(409);
  expect(Object.keys(changes)).toEqual(["workspaces"]);
  expect(store.requests).toEqual([]);
});

type Refusal = {
  because: string;
  body?: () => Record<string, unknown>;
  desktop?: Desktop;
  status: number;
};

const REFUSALS: Refusal[] = [
  {
    because: "without the dictation decision",
    desktop: { emailVerified: false },
    status: 403,
  },
  {
    because: "without the right to create documents",
    desktop: { readOnly: true },
    status: 403,
  },
  {
    because: "for a matter the member does not see",
    body: () => ({ matterId: ids.wsA2 }),
    status: 404,
  },
  {
    because: "without paragraphs",
    body: () => ({ paragraphs: [] }),
    status: 422,
  },
  { because: "without a title", body: () => ({ title: "   " }), status: 422 },
  {
    because: "past four hours",
    body: () => ({
      paragraphs: [{ startMs: 4 * 60 * 60 * 1000 + 1, text: "late" }],
    }),
    status: 422,
  },
  {
    because: "with cleaned-up text and no folder",
    body: () => ({ cleaned: CLEANED }),
    status: 422,
  },
  {
    because: "with a recording and no folder",
    body: () => ({ audio: AUDIO }),
    status: 422,
  },
  {
    because: "with a folder that has no label",
    body: () => ({ folder: { ...FOLDER, instructionsLabel: "" } }),
    status: 422,
  },
  {
    because: "with an unknown field",
    body: () => ({ cleaned: { ...CLEANED, extra: true }, folder: FOLDER }),
    status: 422,
  },
];

test.each(REFUSALS)(
  "a save $because is refused and stores nothing",
  async ({ body = () => ({}), desktop, status }) => {
    const { changes, result } = await changedRows(database, {
      act: async () => await save(body(), desktop),
    });

    expect(result.status).toBe(status);
    expect(changes).toEqual({});
    expect(store.requests).toEqual([]);
  },
);
