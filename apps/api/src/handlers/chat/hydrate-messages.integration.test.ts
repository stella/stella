import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_INPUT_REFUSAL_CODE } from "@stll/api-contract";
import {
  PDF_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";

import type { SafeDb } from "@/api/db/safe-db";
import { userFiles } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { createChatAttachmentPart } from "@/api/handlers/chat/chat-message-parts";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { leftOutFileText } from "@/api/handlers/chat/upload-files";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createUserFileKey } from "@/api/lib/file-key";
import { logger } from "@/api/lib/observability/logger";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { hydrateMessages, localRunAttachmentsOf } from "./stream-chat";

// Evidence for the `no-raw-filename-write` waiver in `hydrateMessages`: the
// filename handed to the provider-bound part is the stored `user_files` value,
// which only `uploadUserFile` writes and only after `sanitizeFilename`. The
// attachment part travels with the request and carries its own `filename`
// metadata, so "read-back, not request input" is a claim about which of the two
// the hydrated part uses — and the read-back is itself bounded to the files of
// threads the caller reads.

setDefaultTimeout(120_000);

const attachmentBytes = new TextEncoder().encode("Attachment body");
const xlsxBytes = new Uint8Array(
  await Bun.file(
    new URL("../../lib/search/__fixtures__/schedule.xlsx", import.meta.url),
  ).arrayBuffer(),
);

const bucket = envBase.S3_BUCKET;
let fake: FakeS3;

/** How many objects hydration has fetched from the store so far. */
const objectReadCount = (): number =>
  fake.requests.filter(({ method }) => method === "GET").length;

/** A name that must never survive to a provider payload unsanitized. */
const HOSTILE_NAME = '../../etc/passwd";rm -rf /';
const STORED_NAME = sanitizeFilename(HOSTILE_NAME);

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;

const ownFileId = toSafeId<"userFile">(Bun.randomUUIDv7());
const ownXlsxFileId = toSafeId<"userFile">(Bun.randomUUIDv7());
const secondOwnXlsxFileId = toSafeId<"userFile">(Bun.randomUUIDv7());
const coworkerFileId = toSafeId<"userFile">(Bun.randomUUIDv7());
const foreignFileId = toSafeId<"userFile">(Bun.randomUUIDv7());
const damagedPdfId = toSafeId<"userFile">(Bun.randomUUIDv7());
const DAMAGED_PDF = "%PDF-1.7 nothing a reader can open";

const attachmentMessage = (
  fileId: SafeId<"userFile">,
  filename: string,
): ChatMessage =>
  asTestRaw<ChatMessage>({
    id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
    role: "user",
    parts: [
      createChatAttachmentPart({
        filename,
        mimeType: PLAIN_TEXT_MIME_TYPE,
        url: toUserFileUrl(fileId),
      }),
    ],
  });

beforeAll(async () => {
  fake = startFakeS3();
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  safeDb = asTestRaw<SafeDb>(
    createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  );

  const ownFileKey = createUserFileKey({
    fileId: ownFileId,
    mimeType: PLAIN_TEXT_MIME_TYPE,
    organizationId: ids.orgA,
  });
  const ownXlsxFileKey = createUserFileKey({
    fileId: ownXlsxFileId,
    mimeType: XLSX_MIME_TYPE,
    organizationId: ids.orgA,
  });
  const secondOwnXlsxFileKey = createUserFileKey({
    fileId: secondOwnXlsxFileId,
    mimeType: XLSX_MIME_TYPE,
    organizationId: ids.orgA,
  });
  const coworkerFileKey = createUserFileKey({
    fileId: coworkerFileId,
    mimeType: PLAIN_TEXT_MIME_TYPE,
    organizationId: ids.orgA,
  });
  const damagedPdfKey = createUserFileKey({
    fileId: damagedPdfId,
    mimeType: PDF_MIME_TYPE,
    organizationId: ids.orgA,
  });
  const foreignFileKey = createUserFileKey({
    fileId: foreignFileId,
    mimeType: PLAIN_TEXT_MIME_TYPE,
    organizationId: ids.orgB,
  });

  await testDb.insert(userFiles).values([
    {
      id: ownFileId,
      userId: ids.userA1,
      fileName: STORED_NAME,
      mimeType: PLAIN_TEXT_MIME_TYPE,
      sizeBytes: attachmentBytes.byteLength,
      sha256Hex: "a".repeat(64),
      s3Key: ownFileKey,
      threadId: ids.chatThreadWorkspaceA1,
    },
    {
      id: ownXlsxFileId,
      userId: ids.userA1,
      fileName: "schedule.xlsx",
      mimeType: XLSX_MIME_TYPE,
      sizeBytes: xlsxBytes.byteLength,
      sha256Hex: "c".repeat(64),
      s3Key: ownXlsxFileKey,
      threadId: ids.chatThreadWorkspaceA1,
    },
    {
      id: secondOwnXlsxFileId,
      userId: ids.userA1,
      fileName: "second-schedule.xlsx",
      mimeType: XLSX_MIME_TYPE,
      sizeBytes: xlsxBytes.byteLength,
      sha256Hex: "d".repeat(64),
      s3Key: secondOwnXlsxFileKey,
      threadId: ids.chatThreadWorkspaceA1,
    },
    {
      id: coworkerFileId,
      userId: ids.userA2,
      fileName: "coworker-notes.txt",
      mimeType: PLAIN_TEXT_MIME_TYPE,
      sizeBytes: attachmentBytes.byteLength,
      sha256Hex: "f".repeat(64),
      s3Key: coworkerFileKey,
      threadId: ids.chatThreadWorkspaceA1,
    },
    {
      id: damagedPdfId,
      userId: ids.userA1,
      fileName: "damaged.pdf",
      mimeType: PDF_MIME_TYPE,
      sizeBytes: DAMAGED_PDF.length,
      sha256Hex: "e".repeat(64),
      s3Key: damagedPdfKey,
      threadId: ids.chatThreadWorkspaceA1,
    },
    {
      id: foreignFileId,
      userId: ids.userB1,
      fileName: sanitizeFilename("other-tenant-brief.txt"),
      mimeType: PLAIN_TEXT_MIME_TYPE,
      sizeBytes: attachmentBytes.byteLength,
      sha256Hex: "b".repeat(64),
      s3Key: foreignFileKey,
      threadId: ids.chatThreadWorkspaceB1,
    },
  ]);

  // Every row above is hydrated from its own stored object, so the store holds
  // exactly what `user_files.s3_key` names.
  fake.put(bucket, ownFileKey, attachmentBytes);
  fake.put(bucket, ownXlsxFileKey, xlsxBytes);
  fake.put(bucket, secondOwnXlsxFileKey, xlsxBytes);
  fake.put(bucket, coworkerFileKey, attachmentBytes);
  fake.put(bucket, foreignFileKey, attachmentBytes);
  fake.put(bucket, damagedPdfKey, new TextEncoder().encode(DAMAGED_PDF));
});

afterAll(async () => {
  await testDb
    .delete(userFiles)
    .where(
      inArray(userFiles.id, [
        ownFileId,
        ownXlsxFileId,
        secondOwnXlsxFileId,
        coworkerFileId,
        foreignFileId,
        damagedPdfId,
      ]),
    );
  fake.stop();
  await releaseRlsFixture();
});

const hydrate = async (message: ChatMessage) =>
  await hydrateMessages({
    filesPlace: { type: "in_messages" },
    messages: [message],
    safeDb,
    sendMode: CHAT_SEND_MODE.rawOverride,
    sentMessageId: undefined,
    userId: ids.userA1,
    zipNameCodePage: "ibm437",
  });

const textOf = (result: Awaited<ReturnType<typeof hydrate>>): string => {
  if (Result.isError(result)) {
    throw result.error;
  }
  return JSON.stringify(result.value);
};

/** Panics travel wrapped, so the reason lives somewhere down the cause chain. */
const causeChainMessages = (thrown: unknown): string[] => {
  const messages: string[] = [];
  let current: unknown = thrown;
  while (current instanceof Error) {
    messages.push(current.message);
    current = current.cause;
  }
  return messages;
};

describe("a PDF that cannot be checked", () => {
  afterEach(() => {
    mock.restore();
  });

  const hydrateThread = async (
    sent: "the file" | "a later message" | "none",
  ) => {
    const holder = attachmentMessage(damagedPdfId, "damaged.pdf");
    const next = asTestRaw<ChatMessage>({
      id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      role: "user",
      parts: [{ type: "text", content: "And the second clause?" }],
    });
    const sentMessageId = {
      "the file": holder.id,
      "a later message": next.id,
      none: undefined,
    }[sent];
    return await hydrateMessages({
      filesPlace: { type: "in_messages" },
      messages: sent === "a later message" ? [holder, next] : [holder],
      safeDb,
      sendMode: CHAT_SEND_MODE.rawOverride,
      sentMessageId,
      userId: ids.userA1,
      zipNameCodePage: "ibm437",
    });
  };

  test("refuses the message that sends it", async () => {
    const hydrated = await hydrateThread("the file");
    expect(hydrated.isErr() && hydrated.error).toMatchObject({
      code: CHAT_INPUT_REFUSAL_CODE.pdfNotChecked,
      status: 422,
    });
  });

  for (const sent of ["a later message", "none"] as const) {
    test(`is named but left out when the request sends ${sent}`, async () => {
      const logged = spyOn(logger, "info");
      const messages = (await hydrateThread(sent)).unwrap();
      // The record gives the reason, never the member's file name.
      expect(
        logged.mock.calls.filter(
          ([message]) => message === "chat.earlier_pdf_left_out",
        ),
      ).toEqual([
        [
          "chat.earlier_pdf_left_out",
          { "error.code": CHAT_INPUT_REFUSAL_CODE.pdfNotChecked },
        ],
      ]);
      expect(messages.at(0)?.parts).toEqual([
        { type: "text", content: leftOutFileText("damaged.pdf") },
      ]);
      const request = JSON.stringify(messages);
      expect(request).toContain("damaged.pdf");
      expect(request).not.toContain(
        new TextEncoder().encode(DAMAGED_PDF).toBase64(),
      );
      if (sent === "a later message") {
        expect(request).toContain("And the second clause?");
      }
    });
  }
});

describe("chat attachment hydration provenance", () => {
  test("names the attachment from the stored row, not from the request part", async () => {
    const hydrated = textOf(
      await hydrate(attachmentMessage(ownFileId, "renamed-by-client.txt")),
    );

    expect(hydrated).toContain(STORED_NAME);
    expect(hydrated).not.toContain("renamed-by-client.txt");
  });

  test("a request part carrying a traversal name cannot reintroduce it", async () => {
    const hydrated = textOf(
      await hydrate(attachmentMessage(ownFileId, HOSTILE_NAME)),
    );

    expect(hydrated).toContain(STORED_NAME);
    expect(hydrated).not.toContain("../../etc/passwd");
  });

  test("a turn on the computer names the file's place beside its text", async () => {
    const message = attachmentMessage(ownFileId, "renamed-by-client.txt");
    const attachments = await localRunAttachmentsOf({
      messages: [message, message],
      safeDb,
    });
    const hydrated = await hydrateMessages({
      filesPlace: { type: "in_run_folder", copied: attachments.unwrap() },
      messages: [message],
      safeDb,
      sendMode: CHAT_SEND_MODE.rawOverride,
      sentMessageId: undefined,
      userId: ids.userA1,
      zipNameCodePage: "ibm437",
    });
    const text = textOf(hydrated);
    expect(text).toContain(`attachments/${ownFileId}/`);
    expect(text).toContain("Attachment body");

    expect(attachments.unwrap()).toEqual([
      {
        path: `attachments/${ownFileId}/${STORED_NAME}`,
        fileId: ownFileId,
        fileName: STORED_NAME,
        s3Key: createUserFileKey({
          fileId: ownFileId,
          mimeType: PLAIN_TEXT_MIME_TYPE,
          organizationId: ids.orgA,
        }),
        source: "message",
      },
    ]);
  });

  test("a turn on the computer copies no more files than its run has room for", async () => {
    const attachments = await localRunAttachmentsOf({
      maxFiles: 0,
      messages: [attachmentMessage(ownFileId, STORED_NAME)],
      safeDb,
    });
    expect(attachments.unwrap()).toEqual([]);
  });

  test("beyond what a run takes the newest files are copied, and the text names the others as not copied", async () => {
    const attached = (fileIds: readonly SafeId<"userFile">[]): ChatMessage =>
      asTestRaw<ChatMessage>({
        id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        role: "user",
        parts: fileIds.map((fileId) =>
          createChatAttachmentPart({
            filename: "renamed-by-client",
            mimeType: PLAIN_TEXT_MIME_TYPE,
            url: toUserFileUrl(fileId),
          }),
        ),
      });
    // Oldest first: one message, then a later one with two files.
    const messages = [
      attached([coworkerFileId]),
      attached([ownFileId, ownXlsxFileId]),
    ];
    for (const [maxFiles, copied] of [
      [0, []],
      [1, [ownXlsxFileId]],
      [2, [ownFileId, ownXlsxFileId]],
      [3, [ownFileId, ownXlsxFileId, coworkerFileId]],
    ] as const) {
      const attachments = (
        await localRunAttachmentsOf({ maxFiles, messages, safeDb })
      ).unwrap();
      expect(attachments.map(({ fileId }) => fileId)).toEqual([...copied]);
      const text = textOf(
        await hydrateMessages({
          filesPlace: { type: "in_run_folder", copied: attachments },
          messages,
          safeDb,
          sendMode: CHAT_SEND_MODE.rawOverride,
          sentMessageId: undefined,
          userId: ids.userA1,
          zipNameCodePage: "ibm437",
        }),
      );
      expect(text.split("was not copied for this turn")).toHaveLength(
        4 - maxFiles,
      );
      for (const { path } of attachments) {
        expect(text).toContain(`is in your folder at ${path}.`);
      }
      // As JSON text: the name's closing quotation mark, then the claim.
      expect(text.split(String.raw`\" is in your folder at `)).toHaveLength(
        maxFiles + 1,
      );
    }
  });

  test("a file attached twice in one message counts where it came last", async () => {
    const message = asTestRaw<ChatMessage>({
      id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      role: "user",
      parts: [ownXlsxFileId, ownFileId, ownXlsxFileId].map((fileId) =>
        createChatAttachmentPart({
          filename: "renamed-by-client",
          mimeType: PLAIN_TEXT_MIME_TYPE,
          url: toUserFileUrl(fileId),
        }),
      ),
    });
    for (const [maxFiles, copied] of [
      [1, [ownXlsxFileId]],
      [2, [ownFileId, ownXlsxFileId]],
    ] as const) {
      const attachments = await localRunAttachmentsOf({
        maxFiles,
        messages: [message],
        safeDb,
      });
      expect(attachments.unwrap().map(({ fileId }) => fileId)).toEqual([
        ...copied,
      ]);
    }
  });

  test("a turn on the computer copies no file of a thread the member does not read", async () => {
    const attachments = await localRunAttachmentsOf({
      messages: [attachmentMessage(foreignFileId, "other-tenant-brief.txt")],
      safeDb,
    });
    expect(attachments.unwrap()).toEqual([]);
  });

  test("hydrates legacy XLSX files and persists their tenant-scoped cache in a batch", async () => {
    const message = asTestRaw<ChatMessage>({
      id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      role: "user",
      parts: [
        createChatAttachmentPart({
          filename: "schedule.xlsx",
          mimeType: XLSX_MIME_TYPE,
          url: toUserFileUrl(ownXlsxFileId),
        }),
        createChatAttachmentPart({
          filename: "second-schedule.xlsx",
          mimeType: XLSX_MIME_TYPE,
          url: toUserFileUrl(secondOwnXlsxFileId),
        }),
      ],
    });

    const firstHydration = textOf(await hydrate(message));
    expect(firstHydration).toContain("Acme s.r.o.");

    const cachedRows = await testDb
      .select({ extractedText: userFiles.extractedText })
      .from(userFiles)
      .where(inArray(userFiles.id, [ownXlsxFileId, secondOwnXlsxFileId]));
    expect(cachedRows).toHaveLength(2);
    for (const { extractedText } of cachedRows) {
      expect(extractedText).toContain("Acme s.r.o.");
    }

    const readsAfterFirstHydration = objectReadCount();
    const secondHydration = textOf(await hydrate(message));
    expect(secondHydration).toContain("Acme s.r.o.");
    // The cached text served the second hydration: no workbook was refetched.
    expect(objectReadCount()).toBe(readsAfterFirstHydration);
  });

  describe("a file on an answer", () => {
    const answerWith = (fileId: SafeId<"userFile">): ChatMessage =>
      asTestRaw<ChatMessage>({
        ...attachmentMessage(fileId, "report.pdf"),
        role: "assistant",
      });
    /** No such row: the answer's file may be gone without breaking the turn. */
    const goneFileId = toSafeId<"userFile">(Bun.randomUUIDv7());

    test.each(
      (
        [
          { type: "in_messages" },
          { type: "in_run_folder", copied: [] },
        ] as const
      ).flatMap((filesPlace) =>
        [CHAT_SEND_MODE.rawOverride, CHAT_SEND_MODE.anonymized].map(
          (sendMode) => ({ filesPlace, place: filesPlace.type, sendMode }),
        ),
      ),
    )(
      "is not fetched, not refused and stays on the message: $place, $sendMode",
      async ({ filesPlace, sendMode }) => {
        const readsBefore = objectReadCount();
        const message = answerWith(ownFileId);
        const hydrated = await hydrateMessages({
          filesPlace,
          messages: [answerWith(goneFileId), message],
          safeDb,
          sendMode,
          sentMessageId: undefined,
          userId: ids.userA1,
          zipNameCodePage: "ibm437",
        });

        expect(Result.isOk(hydrated)).toBe(true);
        expect(objectReadCount()).toBe(readsBefore);
        // Nothing tells the agent the answer's own file was attached.
        expect(JSON.stringify(hydrated.unwrap())).not.toContain(
          "is in your folder",
        );
        expect(hydrated.unwrap().at(1)?.parts).toEqual(message.parts);
      },
    );

    test("is not copied back to the computer, and a member's own file still is", async () => {
      const attachments = await localRunAttachmentsOf({
        messages: [
          answerWith(ownXlsxFileId),
          attachmentMessage(ownFileId, "notes.txt"),
        ],
        safeDb,
      });

      expect(attachments.unwrap().map(({ fileId }) => fileId)).toEqual([
        ownFileId,
      ]);
    });
  });

  test("a file a co-worker sent to the thread is read by whoever sends next", async () => {
    const message = attachmentMessage(coworkerFileId, "coworker-notes.txt");
    const hydrated = textOf(await hydrate(message));
    expect(hydrated).toContain("coworker-notes.txt");
    expect(hydrated).toContain("Attachment body");

    const attachments = await localRunAttachmentsOf({
      messages: [message],
      safeDb,
    });
    expect(attachments.unwrap().map(({ fileId }) => fileId)).toEqual([
      coworkerFileId,
    ]);
  });

  test("a file id of a thread the member does not read hydrates nothing", async () => {
    const rejection = await hydrate(
      attachmentMessage(foreignFileId, "other-tenant-brief.txt"),
    )
      .then((value) => value)
      .catch((error: unknown) => error);

    expect(causeChainMessages(rejection)).toContain(
      "Persisted chat file reference missing user_files row",
    );
  });
});
