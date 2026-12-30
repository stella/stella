/**
 * What a chat reads while an earlier version of a document is on screen: each
 * version holds a sentence the other lacks, so every place one reaches the
 * model can be told apart.
 */
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_EDIT_APPLY_MODE } from "@stll/api-contract";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestState } from "@stll/test-state";

import {
  chatThreads,
  entities,
  entityVersions,
  fields,
  properties,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import resolveFileThread from "@/api/handlers/chat/resolve-file-thread";
import { CODE_MODE_EXECUTE_TOOL_NAME } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each test drives a whole chat turn on a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });

const SENTENCE = {
  earlier: "The tenant repairs the roof.",
  current: "The landlord repairs the roof.",
} as const;
type Version = keyof typeof SENTENCE;

let testDb: TestDatabase;
let ids: TestIds;
let s3: FakeS3;
const documents: {
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
}[] = [];
const threadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

const FILE_OF = {
  word: {
    fileName: "lease.docx",
    mimeType: DOCX_MIME_TYPE,
    write: async (sentence: string) =>
      await minimalDocx(`<w:p><w:r><w:t>${sentence}</w:t></w:r></w:p>`),
  },
  pdf: {
    fileName: "lease.pdf",
    mimeType: PDF_MIME_TYPE,
    write: (sentence: string) => {
      const fixture = new PdfFixture();
      fixture.addPage().drawText(sentence, { x: 72, y: 700, size: 12 });
      return fixture.bytes();
    },
  },
} as const;
type Format = keyof typeof FILE_OF;

const storeFile = async (format: Format, version: Version) => {
  const id = allocateFileObject();
  const { fileName, mimeType, write } = FILE_OF[format];
  const bytes = await write(SENTENCE[version]);
  s3.put(
    env.S3_BUCKET,
    createFileKey({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      fileId: id,
      mimeType,
    }),
    bytes,
    mimeType,
  );
  return {
    type: "file" as const,
    version: 1 as const,
    id,
    fileName,
    mimeType,
    sizeBytes: bytes.byteLength,
    sha256Hex: sha256Hex(bytes),
    encrypted: false,
    pdfFileId: null,
  };
};

const seedDocument = async (format: Format) => {
  const entityId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  const versionIds = {
    earlier: createSafeId<"entityVersion">(),
    current: createSafeId<"entityVersion">(),
  };
  const fieldIds = {
    earlier: createSafeId<"field">(),
    current: createSafeId<"field">(),
  };
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    name: "Lease",
    kind: "document",
  });
  await testDb.insert(properties).values({
    id: propertyId,
    workspaceId: ids.wsA1,
    name: "Lease file",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    kinds: ["document"],
  });
  await testDb.insert(entityVersions).values([
    {
      id: versionIds.earlier,
      entityId,
      workspaceId: ids.wsA1,
      versionNumber: 1,
    },
    {
      id: versionIds.current,
      entityId,
      workspaceId: ids.wsA1,
      versionNumber: 2,
    },
  ]);
  await testDb
    .update(entities)
    .set({ currentVersionId: versionIds.current })
    .where(eq(entities.id, entityId));
  await testDb.insert(fields).values([
    {
      id: fieldIds.earlier,
      entityVersionId: versionIds.earlier,
      workspaceId: ids.wsA1,
      propertyId,
      content: await storeFile(format, "earlier"),
    },
    {
      id: fieldIds.current,
      entityVersionId: versionIds.current,
      workspaceId: ids.wsA1,
      propertyId,
      content: await storeFile(format, "current"),
    },
  ]);
  const seeded = { entityId, propertyId, fieldIds };
  documents.push(seeded);
  return seeded;
};

beforeEach(() => {
  s3 = startFakeS3();
});

afterEach(async () => {
  s3.stop();
  const seeded = documents.splice(0);
  await testDb.delete(entities).where(
    inArray(
      entities.id,
      seeded.map(({ entityId }) => entityId),
    ),
  );
  await testDb.delete(properties).where(
    inArray(
      properties.id,
      seeded.map(({ propertyId }) => propertyId),
    ),
  );
});

afterAll(async () => {
  await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
  await releaseRlsFixture();
});

const scopes = () => {
  const database = markRlsDatabase(executeRowsDatabase(testDb));
  const identity = {
    organizationId: ids.orgA,
    serverValidatedWorkspaceIds: [ids.wsA1],
    userId: ids.userA1,
  };
  return {
    safeDb: createMembershipSafeDb(database, identity),
    scopedDb: createMembershipScopedDb(database, identity),
  };
};

/** The document as the prompt names it: the first one the thread refers to. */
const DOCUMENT_REF = "ent_1";
const READ_CALL_ID = "call-read";
const READ_SCRIPT = `return await external_read_content_across_matters({ document_id: "${DOCUMENT_REF}" });`;

type Send = {
  onScreen: Version;
  sendMode: (typeof CHAT_SEND_MODE)[keyof typeof CHAT_SEND_MODE];
  format: Format;
  /** A page whose reader may edit the Word file sends the text it shows. */
  edits:
    "none" | (typeof CHAT_EDIT_APPLY_MODE)[keyof typeof CHAT_EDIT_APPLY_MODE];
};

/**
 * One question about the file on screen. The model reads the document the way
 * its prompt tells it to, and answers.
 */
const askAbout = async ({ edits, format, onScreen, sendMode }: Send) => {
  const document = await seedDocument(format);
  const threadId = createSafeId<"chatThread">();
  threadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Lease",
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  });
  const model = installScriptedProvider({ testState });
  const harness = createApprovalHarness({
    ...scopes(),
    ids,
    model,
    sources: { contextMatterIds: [ids.wsA1] },
    testDb,
    workspaceId: ids.wsA1,
  });
  try {
    harness.script(threadId, [
      {
        type: "step",
        toolCalls: [
          {
            arguments: JSON.stringify({ typescriptCode: READ_SCRIPT }),
            toolCallId: READ_CALL_ID,
            toolName: CODE_MODE_EXECUTE_TOOL_NAME,
          },
        ],
      },
      { type: "step", text: "It is in the lease.", toolCalls: [] },
    ]);
    const sent = await harness.send(
      harness.sendContext({
        activeFile: {
          entityId: document.entityId,
          fileFieldId: document.fieldIds[onScreen],
          fileName: FILE_OF[format].fileName,
          ...(edits === "none"
            ? { supportsDocxEdits: false }
            : {
                supportsDocxEdits: true,
                docxEditSnapshot: {
                  canApplyEdits: true,
                  blocks: [
                    { id: "b1", kind: "paragraph", text: SENTENCE[onScreen] },
                  ],
                },
              }),
        },
        editApplyMode: edits === "none" ? undefined : edits,
        message: {
          id: createSafeId<"chatMessage">(),
          parts: [{ content: "Who repairs the roof?", type: "text" }],
          role: "user",
        },
        runId: `run-${Bun.randomUUIDv7()}`,
        sendMode,
        threadId,
      }),
    );
    if (sent.status !== "streamed") {
      return panic(`The send was refused: ${JSON.stringify(sent)}`);
    }
    const given =
      model.handedOverTo(threadId).at(0) ?? panic("No model was asked");
    const answer = await harness.lastAssistant(threadId);
    const read =
      answer.parts
        .filter((part) => part.type === "tool-call")
        .find(({ id }) => id === READ_CALL_ID)?.output ??
      panic("The document was not read");
    return {
      /** Everything the model holds before it reads anything itself. */
      given,
      read: JSON.stringify(read),
    };
  } finally {
    await harness.close();
  }
};

const holds = (text: string) => ({
  earlier: text.includes(SENTENCE.earlier),
  current: text.includes(SENTENCE.current),
});

const EARLIER_SENDS = Object.values(CHAT_SEND_MODE).flatMap((sendMode) =>
  (["none", ...Object.values(CHAT_EDIT_APPLY_MODE)] as const).map((edits) => ({
    edits,
    format: "word" as const,
    sendMode,
  })),
);

describe("a question about the version on screen", () => {
  test("reads the current version while that one is on screen", async () => {
    const { read } = await askAbout({
      edits: "none",
      format: "word",
      onScreen: "current",
      sendMode: CHAT_SEND_MODE.rawOverride,
    });

    expect(holds(read)).toEqual({ earlier: false, current: true });
  });

  test("attaches an earlier PDF to a message sent as it is", async () => {
    const { given } = await askAbout({
      edits: "none",
      format: "pdf",
      onScreen: "earlier",
      sendMode: CHAT_SEND_MODE.rawOverride,
    });

    expect(given).toContain("The exact historical version of the active file");
  });

  test("attaches an earlier PDF to an anonymized message", async () => {
    const { given } = await askAbout({
      edits: "none",
      format: "pdf",
      onScreen: "earlier",
      sendMode: CHAT_SEND_MODE.anonymized,
    });

    expect(given).toContain("The exact historical version of the active file");
  });

  test.each(EARLIER_SENDS)(
    "hands the model the earlier version ($sendMode, edits: $edits)",
    async (send) => {
      const { given } = await askAbout({ onScreen: "earlier", ...send });

      expect(holds(given)).toEqual({ earlier: true, current: false });
    },
  );

  test.each(EARLIER_SENDS)(
    "reads no other version than the earlier one ($sendMode, edits: $edits)",
    async (send) => {
      const { read } = await askAbout({ onScreen: "earlier", ...send });

      expect(holds(read).current).toBe(false);
    },
  );

  test("a first message on an earlier version opens a chat", async () => {
    const document = await seedDocument("word");
    const resolved = await resolveFileThread.handler(
      createTestHandlerContext<Parameters<typeof resolveFileThread.handler>[0]>(
        {
          ...scopes(),
          audit: async () => undefined,
          body: {
            entityId: document.entityId,
            fieldId: document.fieldIds.earlier,
          },
          session: { activeOrganizationId: ids.orgA },
          user: { id: ids.userA1 },
          workspaceId: ids.wsA1,
        },
      ),
    );

    expect(resolved).toMatchObject({ threadId: expect.any(String) });
  });
});
