import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { API_FILE_SECURITY_REJECTED_ERROR_CODE } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import {
  auditLogs,
  chatFileDocuments,
  chatThreads,
  chatThreadShares,
  entities,
  fields,
  properties,
  userFiles,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { chatRoute } from "@/api/handlers/chat/routes";
import { entitiesRoute } from "@/api/handlers/entities/routes";
import { userFilesRoute } from "@/api/handlers/user-files/routes";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { injectStamp } from "@/api/lib/docx-stamp";
import { createUserFileKey } from "@/api/lib/file-key";
import { createFileKey } from "@/api/lib/files/utils";
import { LIMITS } from "@/api/lib/limits";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { createMatterWithMember } from "@/api/tests/helpers/matter-with-member";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import type { TestServer } from "@/api/tests/helpers/test-server";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real sign-in, the security scan and PGlite run in-process.
setDefaultTimeout(180_000);

let db: TestDatabase;
let store: FakeS3;
let api: TestServer;
let owner: HumanBrowser;
let member: HumanBrowser;
let organizationId: SafeId<"organization">;
/** Both people's matter. */
let sharedMatter: SafeId<"workspace">;
/** A matter only the chat's owner can open. */
let ownersMatter: SafeId<"workspace">;

beforeAll(async () => {
  db = await initAgentAuthTestDb();
  const matter = await createMatterWithMember(db);
  owner = matter.owner;
  member = matter.member;
  organizationId = toSafeId<"organization">(matter.organizationId);
  sharedMatter = matter.workspaceId;
  ownersMatter = await insertMatter("Lease review", [owner.userId]);
  await insertFileColumn(sharedMatter);
  for (const statement of LOG_OWED_FLOWS) {
    await db.execute(statement);
  }
  api = serveRoutesForTest([...chatRoute, ...entitiesRoute, ...userFilesRoute]);
});

afterAll(async () => {
  await api[Symbol.asyncDispose]();
  await releaseAgentAuthTestDb();
});

beforeEach(() => {
  store = startFakeS3();
});

afterEach(() => {
  store.stop();
});

// Owed work is removed once it ran, which may be before a test reads it.
const LOG_OWED_FLOWS = [
  sql`CREATE TABLE owed_flows_log (document uuid, file_name text)`,
  sql`CREATE FUNCTION log_owed_flows() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      INSERT INTO public.owed_flows_log VALUES (NEW.source_id, NEW.payload->>'fileName');
      RETURN NEW;
    END $$`,
  sql`CREATE TRIGGER log_owed_flows AFTER INSERT ON owed_work
    FOR EACH ROW WHEN (NEW.kind = 'upload_flows') EXECUTE FUNCTION log_owed_flows()`,
];

const owedFlows = async (entityId: string) =>
  (
    await db.execute(
      sql`SELECT file_name FROM owed_flows_log WHERE document = ${entityId}`,
    )
  ).rows;

const insertFileColumn = async (workspaceId: SafeId<"workspace">) => {
  await db.insert(properties).values({
    id: createSafeId<"property">(),
    workspaceId,
    name: "File",
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
};

const insertMatter = async (
  name: string,
  people: readonly string[],
  status: "active" | "archived" = "active",
) => {
  const id = createSafeId<"workspace">();
  await db.insert(workspaces).values({
    id,
    organizationId,
    name,
    reference: `LR-${id.slice(-6)}`,
    status,
  });
  await db.insert(workspaceMembers).values(
    people.map((userId) => ({
      id: createSafeId<"workspaceMember">(),
      workspaceId: id,
      userId: toSafeId<"user">(userId),
    })),
  );
  await insertFileColumn(id);
  return id;
};

const insertChat = async (workspaceId: SafeId<"workspace"> | null = null) => {
  const id = createSafeId<"chatThread">();
  await db.insert(chatThreads).values({
    id,
    organizationId,
    userId: toSafeId<"user">(owner.userId),
    title: "Notice periods",
    ...(workspaceId === null
      ? {}
      : { workspaceId, dataWorkspaceIds: [workspaceId] }),
  });
  return id;
};

const insertFile = async (
  threadId: SafeId<"chatThread">,
  {
    bytes = new TextEncoder().encode(`Notice periods ${Bun.randomUUIDv7()}`),
    fileName = "notice-periods.txt",
    mimeType = "text/plain",
  }: { bytes?: Uint8Array; fileName?: string; mimeType?: string } = {},
) => {
  const id = createSafeId<"userFile">();
  const s3Key = createUserFileKey({ fileId: id, mimeType, organizationId });
  store.put(envBase.S3_BUCKET, s3Key, bytes, mimeType);
  await db.insert(userFiles).values({
    id,
    threadId,
    userId: toSafeId<"user">(owner.userId),
    fileName,
    mimeType,
    sizeBytes: bytes.byteLength,
    sha256Hex: sha256Hex(bytes),
    s3Key,
  });
  return { id, bytes, s3Key };
};

const savedSchema = v.object({
  fileId: v.string(),
  entityId: v.string(),
  workspaceId: v.string(),
  workspaceName: v.string(),
});
const listSchema = v.object({
  type: v.picklist(["complete", "partial"]),
  documents: v.array(
    v.object({
      fileId: v.string(),
      entityId: v.string(),
      workspaceId: v.string(),
      workspaceName: v.string(),
    }),
  ),
});

type Save = {
  threadId: string;
  fileId: string;
  workspaceId: string;
  actor?: HumanBrowser;
};

const post = async ({ threadId, fileId, workspaceId, actor = owner }: Save) =>
  await api.fetch(
    `http://localhost/chat/threads/${threadId}/files/${fileId}/document`,
    {
      method: "POST",
      headers: {
        ...Object.fromEntries(new Headers(actor.headers())),
        "content-type": "application/json",
      },
      body: JSON.stringify({ workspaceId, parentId: null }),
    },
  );

const save = async (options: Save) => {
  const response = await post(options);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return v.parse(savedSchema, JSON.parse(text));
};

const list = async (threadId: string, actor: HumanBrowser = owner) => {
  const response = await api.fetch(
    `http://localhost/chat/threads/${threadId}/file-documents`,
    {
      headers: actor.headers(),
    },
  );
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return v.parse(listSchema, JSON.parse(text)).documents;
};

const fillMatter = async (workspaceId: SafeId<"workspace">) => {
  await db.execute(
    sql`INSERT INTO entities (id, workspace_id, name) SELECT gen_random_uuid(), ${workspaceId}, 'Filler' FROM generate_series(1, ${LIMITS.entitiesCount})`,
  );
};

/** The document as the matter holds it, read past the API. */
const storedDocument = async (entityId: string) => {
  const row = (
    await db
      .select({
        name: entities.name,
        workspaceId: entities.workspaceId,
        createdBy: entities.createdBy,
        content: fields.content,
      })
      .from(entities)
      .innerJoin(fields, eq(fields.entityVersionId, entities.currentVersionId))
      .where(eq(entities.id, toSafeId<"entity">(entityId)))
  ).at(0);
  if (row?.content.type !== "file") {
    return null;
  }
  const { fileName, id, mimeType } = row.content;
  const bytes = store.objects.get(
    `${envBase.S3_BUCKET}/${createFileKey({
      organizationId,
      workspaceId: row.workspaceId,
      fileId: id,
      mimeType,
    })}`,
  )?.bytes;
  return {
    createdBy: row.createdBy,
    name: row.name,
    fileName,
    workspaceId: row.workspaceId,
    // A digest, so that a failure names what differs in a line.
    sha256Hex: bytes === undefined ? null : sha256Hex(bytes),
  };
};

const documentCount = async (workspaceId: SafeId<"workspace">) =>
  await db.$count(entities, eq(entities.workspaceId, workspaceId));

describe("saving a chat's file to a matter", () => {
  test("makes one document with the file's bytes, and the chat names it after a reload", async () => {
    // Its own matter: a name another test stored there would get a suffix.
    const matter = await insertMatter("Notice periods", [owner.userId]);
    const threadId = await insertChat(matter);
    const file = await insertFile(threadId);

    const saved = await save({
      threadId,
      fileId: file.id,
      workspaceId: matter,
    });

    expect(await storedDocument(saved.entityId)).toEqual({
      sha256Hex: sha256Hex(file.bytes),
      createdBy: owner.userId,
      // The document and its file have one name.
      name: "notice-periods.txt",
      fileName: "notice-periods.txt",
      workspaceId: matter,
    });
    const audited = await db
      .select({
        metadata: auditLogs.metadata,
        workspaceId: auditLogs.workspaceId,
      })
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, saved.entityId));
    expect(audited).toEqual([
      {
        metadata: expect.objectContaining({
          provenance: { type: "chat_file", sourceFileId: file.id },
        }),
        workspaceId: matter,
      },
    ]);
    const listed = await list(threadId);
    expect(listed).toEqual([
      {
        fileId: file.id,
        entityId: saved.entityId,
        workspaceId: matter,
        workspaceName: "Notice periods",
      },
    ]);

    expect(
      await save({ threadId, fileId: file.id, workspaceId: matter }),
    ).toEqual(saved);
    expect(await documentCount(matter)).toBe(1);
    // The matter's upload flows are owed once, with the document.
    expect(await owedFlows(saved.entityId)).toEqual([
      { file_name: "notice-periods.txt" },
    ]);
  });

  test("two saves at once end with one document", async () => {
    const threadId = await insertChat();
    const file = await insertFile(threadId);
    const before = await documentCount(sharedMatter);
    const request = { threadId, fileId: file.id, workspaceId: sharedMatter };

    const [first, second] = await Promise.all([save(request), save(request)]);

    expect(second).toEqual(first);
    expect(await documentCount(sharedMatter)).toBe(before + 1);
    expect(await list(threadId)).toHaveLength(1);
  });

  test("bytes the matter already holds keep their document", async () => {
    const threadId = await insertChat();
    const file = await insertFile(threadId);
    const copy = await insertFile(threadId, {
      bytes: file.bytes,
      fileName: "copy.txt",
    });
    const saved = await save({
      threadId,
      fileId: file.id,
      workspaceId: sharedMatter,
    });

    expect(
      await save({ threadId, fileId: copy.id, workspaceId: sharedMatter }),
    ).toEqual({ ...saved, fileId: copy.id });
    expect(new Set((await list(threadId)).map(({ fileId }) => fileId))).toEqual(
      new Set<string>([file.id, copy.id]),
    );
  });

  /**
   * Deletes the next linked document as its link is written, which is what a
   * delete landing between the search for the bytes and the link does.
   */
  const deleteBeforeLinking = async () => {
    // One statement a call: the driver prepares each of them.
    await db.execute(sql`
      CREATE FUNCTION test_link_race() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        DELETE FROM entities WHERE id = NEW.entity_id;
        RETURN NEW;
      END $$
    `);
    await db.execute(
      sql`CREATE TRIGGER test_link_race BEFORE INSERT ON chat_file_documents FOR EACH ROW EXECUTE FUNCTION test_link_race()`,
    );
    return {
      [Symbol.asyncDispose]: async () => {
        await db.execute(
          sql`DROP TRIGGER test_link_race ON chat_file_documents`,
        );
        await db.execute(sql`DROP FUNCTION test_link_race()`);
      },
    };
  };

  test("a document deleted before its link is written is a conflict, and the next save works", async () => {
    const threadId = await insertChat();
    const file = await insertFile(threadId);
    const copy = await insertFile(threadId, { bytes: file.bytes });
    const saved = await save({
      threadId,
      fileId: file.id,
      workspaceId: sharedMatter,
    });
    const request = { threadId, fileId: copy.id, workspaceId: sharedMatter };
    {
      await using _race = await deleteBeforeLinking();
      const response = await post(request);
      const text = await response.text();
      expect(response.status, text).toBe(409);
      expect(JSON.parse(text)).toMatchObject({ code: "conflict" });
    }
    expect(await list(threadId)).toHaveLength(1);

    expect(await save(request)).toEqual({ ...saved, fileId: copy.id });
    expect(await list(threadId)).toHaveLength(2);
  });

  test("a file already saved answers without its stored bytes", async () => {
    const threadId = await insertChat();
    const file = await insertFile(threadId);
    const request = { threadId, fileId: file.id, workspaceId: sharedMatter };
    const saved = await save(request);
    store.objects.delete(`${envBase.S3_BUCKET}/${file.s3Key}`);

    expect(await save(request)).toEqual(saved);
  });

  test("a full matter answers with the document it holds, and refuses a new one", async () => {
    const matter = await insertMatter("Full lease", [owner.userId]);
    const threadId = await insertChat();
    const file = await insertFile(threadId);
    const copy = await insertFile(threadId, { bytes: file.bytes });
    const other = await insertFile(threadId);
    const saved = await save({
      threadId,
      fileId: file.id,
      workspaceId: matter,
    });
    await fillMatter(matter);

    expect(
      await save({ threadId, fileId: copy.id, workspaceId: matter }),
    ).toEqual({ ...saved, fileId: copy.id });
    const refused = await post({
      threadId,
      fileId: other.id,
      workspaceId: matter,
    });
    const text = await refused.text();
    expect(JSON.parse(text)).toMatchObject({ code: "entity_limit_reached" });
    expect(new Set((await list(threadId)).map(({ fileId }) => fileId))).toEqual(
      new Set<string>([file.id, copy.id]),
    );
  });

  test("a downloaded copy of a document answers with that document, also in a full matter", async () => {
    const matter = await insertMatter("Stamped lease", [owner.userId]);
    const threadId = await insertChat();
    const plain = await Bun.file(
      new URL(
        "../../case-law/ingestion/parsers/__fixtures__/hu-bhgy-decision.docx",
        import.meta.url,
      ),
    ).arrayBuffer();
    // A download names the version it came from inside the file.
    const stamped = new Uint8Array(
      await injectStamp(
        plain,
        "TEST-001-1",
        "abcdefgh",
        "https://example.test",
      ),
    );
    const docx = {
      bytes: stamped,
      fileName: "lease.docx",
      mimeType: DOCX_MIME_TYPE,
    };
    const file = await insertFile(threadId, docx);
    const copy = await insertFile(threadId, docx);
    const saved = await save({
      threadId,
      fileId: file.id,
      workspaceId: matter,
    });
    // The matter holds the file without that reference.
    expect((await storedDocument(saved.entityId))?.sha256Hex).not.toBe(
      sha256Hex(stamped),
    );
    await fillMatter(matter);
    const puts = () =>
      store.requests.filter(({ method }) => method === "PUT").length;
    const putsBefore = puts();

    expect(
      await save({ threadId, fileId: copy.id, workspaceId: matter }),
    ).toEqual({ ...saved, fileId: copy.id });
    expect(puts()).toBe(putsBefore);
  });

  test("the last save comes first, also of a file saved there before and past the list's end", async () => {
    const threadId = await insertChat();
    const file = await insertFile(threadId);
    const request = { threadId, fileId: file.id };
    const first = await save({ ...request, workspaceId: ownersMatter });
    const second = await save({ ...request, workspaceId: sharedMatter });
    expect(await list(threadId)).toEqual([second, first]);

    expect(await save({ ...request, workspaceId: ownersMatter })).toEqual(
      first,
    );
    expect(await list(threadId)).toEqual([first, second]);

    // More files saved since than one answer lists.
    const newer = Array.from({ length: 200 }, () => ({
      id: createSafeId<"userFile">(),
    }));
    await db.insert(userFiles).values(
      newer.map(({ id }) => ({
        id,
        threadId,
        userId: toSafeId<"user">(owner.userId),
        fileName: "newer.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
        sha256Hex: "a".repeat(64),
        s3Key: createUserFileKey({
          fileId: id,
          mimeType: "text/plain",
          organizationId,
        }),
      })),
    );
    await db.insert(chatFileDocuments).values(
      newer.map(({ id }) => ({
        userFileId: id,
        workspaceId: sharedMatter,
        entityId: toSafeId<"entity">(second.entityId),
      })),
    );
    expect(
      (await list(threadId)).some(({ fileId }) => fileId === file.id),
    ).toBe(false);

    await save({ ...request, workspaceId: ownersMatter });
    expect((await list(threadId)).at(0)).toEqual(first);
  });

  test("an anonymized chat saves the bytes its download gives", async () => {
    const threadId = await insertChat();
    const file = await insertFile(threadId);
    await db
      .update(chatThreads)
      .set({ usedAnonymization: true })
      .where(eq(chatThreads.id, threadId));
    const link = await api.fetch(
      `http://localhost/user-files/${file.id}/content`,
      {
        headers: owner.headers(),
        redirect: "manual",
      },
    );
    const location = link.headers.get("location");
    expect(location).not.toBeNull();
    const downloaded = await fetch(location ?? "");

    const saved = await save({
      threadId,
      fileId: file.id,
      workspaceId: sharedMatter,
    });

    expect((await storedDocument(saved.entityId))?.sha256Hex).toBe(
      sha256Hex(new Uint8Array(await downloaded.arrayBuffer())),
    );
  });
});

describe("who may save and see it", () => {
  test("a reader of a shared chat saves to a matter they can write, and sees only matters they can open", async () => {
    const threadId = await insertChat(sharedMatter);
    const file = await insertFile(threadId);
    await save({ threadId, fileId: file.id, workspaceId: ownersMatter });

    const beforeShare = await post({
      threadId,
      fileId: file.id,
      workspaceId: sharedMatter,
      actor: member,
    });
    expect(beforeShare.status).toBe(404);
    expect(await list(threadId, member)).toEqual([]);

    await db.insert(chatThreadShares).values({
      threadId,
      organizationId,
      targetKind: "matter",
      workspaceId: sharedMatter,
      role: "view",
      invitedByUserId: toSafeId<"user">(owner.userId),
    });
    expect(await list(threadId, member)).toEqual([]);
    const intoClosed = await post({
      threadId,
      fileId: file.id,
      workspaceId: ownersMatter,
      actor: member,
    });
    expect(intoClosed.status).toBe(404);
    expect(await intoClosed.text()).not.toContain("Lease review");

    const saved = await save({
      threadId,
      fileId: file.id,
      workspaceId: sharedMatter,
      actor: member,
    });
    expect((await storedDocument(saved.entityId))?.createdBy).toBe(
      member.userId,
    );
    expect(
      (await list(threadId, member)).map(({ workspaceId }) => workspaceId),
    ).toEqual([sharedMatter]);
    expect(await list(threadId)).toHaveLength(2);
  });

  test("a file of another chat and an archived matter are refused, and nothing is stored", async () => {
    const threadId = await insertChat();
    const otherThreadId = await insertChat();
    const file = await insertFile(threadId);
    const archived = await insertMatter(
      "Closed lease",
      [owner.userId],
      "archived",
    );
    const before = await documentCount(sharedMatter);

    const wrongChat = await post({
      threadId: otherThreadId,
      fileId: file.id,
      workspaceId: sharedMatter,
    });
    expect(wrongChat.status).toBe(404);
    const closed = await post({
      threadId,
      fileId: file.id,
      workspaceId: archived,
    });
    expect(closed.status).toBe(409);
    expect(await documentCount(sharedMatter)).toBe(before);
    expect(await documentCount(archived)).toBe(0);
  });

  test("a file the scan refuses says so and is not stored", async () => {
    const threadId = await insertChat();
    const file = await insertFile(threadId, {
      // A program under a PDF's name and type.
      bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]),
      fileName: "notice-periods.pdf",
      mimeType: "application/pdf",
    });
    const before = await documentCount(sharedMatter);

    const refused = await post({
      threadId,
      fileId: file.id,
      workspaceId: sharedMatter,
    });

    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({
      code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
    });
    expect(await documentCount(sharedMatter)).toBe(before);
    expect(await list(threadId)).toEqual([]);
  });
});

describe("the chat's file and the matter's document live apart", () => {
  test("a deleted document frees its file to be saved again", async () => {
    const threadId = await insertChat();
    const file = await insertFile(threadId);
    const request = { threadId, fileId: file.id, workspaceId: sharedMatter };
    const saved = await save(request);

    const deleted = await api.fetch(
      `http://localhost/entities/${sharedMatter}`,
      {
        method: "DELETE",
        headers: {
          ...Object.fromEntries(new Headers(owner.headers())),
          "content-type": "application/json",
        },
        body: JSON.stringify({ entityIds: [saved.entityId] }),
      },
    );
    expect(deleted.status, await deleted.text()).toBe(200);

    expect(await list(threadId)).toEqual([]);
    expect(await db.$count(userFiles, eq(userFiles.id, file.id))).toBe(1);
    const again = await save(request);
    expect(again.entityId).not.toBe(saved.entityId);
    expect((await storedDocument(again.entityId))?.sha256Hex).toBe(
      sha256Hex(file.bytes),
    );
  });

  test("a deleted chat leaves the document and its bytes", async () => {
    const threadId = await insertChat();
    const file = await insertFile(threadId);
    const saved = await save({
      threadId,
      fileId: file.id,
      workspaceId: sharedMatter,
    });

    const deleted = await api.fetch(
      `http://localhost/chat/threads/${threadId}`,
      {
        method: "DELETE",
        headers: owner.headers(),
      },
    );
    expect(deleted.status, await deleted.text()).toBe(200);

    expect(await db.$count(userFiles, eq(userFiles.id, file.id))).toBe(0);
    expect(
      await db.$count(
        chatFileDocuments,
        and(
          eq(chatFileDocuments.userFileId, file.id),
          eq(chatFileDocuments.workspaceId, sharedMatter),
        ),
      ),
    ).toBe(0);
    expect((await storedDocument(saved.entityId))?.sha256Hex).toBe(
      sha256Hex(file.bytes),
    );
  });
});
