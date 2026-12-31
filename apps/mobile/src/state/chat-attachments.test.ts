import { describe, expect, test } from "bun:test";

import { chatFileMimeType } from "@stll/api-contract/chat-file-types";
import {
  CHAT_FILE_ANONYMIZATION_REFUSAL_CODE,
  CHAT_LOCAL_RUN_ANONYMIZED_REFUSAL_CODE,
} from "@stll/api-contract/chat-run-target";
import {
  API_FILE_SECURITY_REJECTED_ERROR_CODE,
  API_VALIDATION_ERROR_CODE,
  CHAT_INPUT_REFUSAL_CODE,
  ENCRYPTED_CONTENT_ERROR_CODE,
} from "@stll/api-contract/error";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { CHAT_FILES_PER_MESSAGE } from "@stll/chat-limits";

import { ApiRequestError } from "./api-request";
import {
  admitPickedFiles,
  answeredRefusal,
  asWrittenGetsPast,
  attachmentParts,
  attachmentsSendable,
  base64Bytes,
  CHAT_FILE_MAX_BYTES,
  readAttachment,
  readBoundedDataUrl,
  readyFiles,
  sendRefusal,
  sendsAnonymized,
  steersDraft,
} from "./chat-attachments";
import type {
  ChatAttachment,
  ChatDraft,
  SendRefusal,
} from "./chat-attachments";

const counter = () => {
  let next = 0;
  return () => {
    next += 1;
    return `file-${next}`;
  };
};

const reading = (name: string, mimeType: ChatAttachment["mimeType"]) =>
  ({
    id: name,
    uri: `file:///tmp/${name}`,
    name,
    mimeType,
    size: undefined,
    state: { status: "reading" },
  }) satisfies ChatAttachment;

describe("which picked files chat takes", () => {
  test("takes the picker's type when chat takes it, else the name's extension", () => {
    expect(chatFileMimeType("Lease.pdf", "application/pdf")).toBe(
      "application/pdf",
    );
    expect(chatFileMimeType("Notes.TXT", "text/plain; charset=utf-8")).toBe(
      "text/plain",
    );
    expect(chatFileMimeType("Draft.docx", "application/octet-stream")).toBe(
      DOCX_MIME_TYPE,
    );
    expect(chatFileMimeType("Scan.JPEG", undefined)).toBe("image/jpeg");
    expect(chatFileMimeType("setup.exe", "application/x-msdownload")).toBe(
      undefined,
    );
    expect(chatFileMimeType("Contract", null)).toBe(undefined);
  });

  test("adds files to read, leaving out unknown kinds, oversized files and those past the limit", () => {
    const { added, refused } = admitPickedFiles({
      current: [],
      newId: counter(),
      picked: [
        { uri: "file:///a.pdf", name: "a.pdf", mimeType: "application/pdf" },
        { uri: "file:///b.exe", name: "b.exe", mimeType: null },
        {
          uri: "file:///c.pdf",
          name: "c.pdf",
          size: CHAT_FILE_MAX_BYTES + 1,
        },
      ],
    });
    expect(added).toEqual([
      {
        id: "file-1",
        uri: "file:///a.pdf",
        name: "a.pdf",
        mimeType: "application/pdf",
        size: undefined,
        state: { status: "reading" },
      },
    ]);
    // The first reason a file was left out is the one reported.
    expect(refused).toBe("unsupported");
  });

  test("stops at the files one message may carry", () => {
    const current = Array.from(
      { length: CHAT_FILES_PER_MESSAGE - 1 },
      (_, index) => reading(`${index}.pdf`, "application/pdf"),
    );
    const { added, refused } = admitPickedFiles({
      current,
      newId: counter(),
      picked: [
        { uri: "file:///x.png", name: "x.png", mimeType: "image/png", size: 4 },
        { uri: "file:///y.png", name: "y.png", mimeType: "image/png", size: 4 },
      ],
    });
    expect(added.map(({ name }) => name)).toEqual(["x.png"]);
    expect(refused).toBe("too-many");
  });

  test("reports nothing when every file was taken", () => {
    expect(
      admitPickedFiles({
        current: [],
        newId: counter(),
        picked: [{ uri: "file:///a.md", name: "a.md" }],
      }).refused,
    ).toBeUndefined();
  });

  test("checks disk size when the picker omits file.size", () => {
    const sizes = new Map<string, number>([
      ["file:///big.pdf", CHAT_FILE_MAX_BYTES + 1],
      ["file:///ok.pdf", CHAT_FILE_MAX_BYTES],
    ]);
    const { added, refused } = admitPickedFiles({
      current: [],
      fileSize: (uri) => sizes.get(uri),
      newId: counter(),
      picked: [
        {
          uri: "file:///big.pdf",
          name: "big.pdf",
          mimeType: "application/pdf",
        },
        { uri: "file:///ok.pdf", name: "ok.pdf", mimeType: "application/pdf" },
      ],
    });
    expect(refused).toBe("too-large");
    expect(added).toEqual([
      {
        id: "file-1",
        uri: "file:///ok.pdf",
        name: "ok.pdf",
        mimeType: "application/pdf",
        size: CHAT_FILE_MAX_BYTES,
        state: { status: "reading" },
      },
    ]);
  });
});

describe("bounded data URL reading", () => {
  test("fails fast on disk size without fetching or base64-encoding", async () => {
    let fetched = false;
    let encoded = false;
    const outcome = await readBoundedDataUrl("file:///huge.pdf", {
      fileSize: () => CHAT_FILE_MAX_BYTES + 1,
      fetchUri: async () => {
        fetched = true;
        return await Promise.resolve(new Response("ok"));
      },
      readBlob: async () => {
        encoded = true;
        return await Promise.resolve("data:application/pdf;base64,b2s=");
      },
    });
    expect(outcome).toEqual({ status: "too-large" });
    expect(fetched).toBe(false);
    expect(encoded).toBe(false);
  });

  test("fails fast on content-length or blob size before base64-encoding", async () => {
    let encodedFromHeader = false;
    const fromHeader = await readBoundedDataUrl("content://huge-header.pdf", {
      fileSize: () => undefined,
      fetchUri: async () =>
        await Promise.resolve(
          new Response("x", {
            headers: { "content-length": String(CHAT_FILE_MAX_BYTES + 1) },
          }),
        ),
      readBlob: async () => {
        encodedFromHeader = true;
        return await Promise.resolve("data:application/pdf;base64,eA==");
      },
    });
    expect(fromHeader).toEqual({ status: "too-large" });
    expect(encodedFromHeader).toBe(false);

    let encodedFromBlob = false;
    const fromBlob = await readBoundedDataUrl("content://huge-blob.pdf", {
      fileSize: () => undefined,
      maxBytes: 4,
      fetchUri: async () => await Promise.resolve(new Response("12345")),
      readBlob: async () => {
        encodedFromBlob = true;
        return await Promise.resolve("data:application/pdf;base64,MTIzNDU=");
      },
    });
    expect(fromBlob).toEqual({ status: "too-large" });
    expect(encodedFromBlob).toBe(false);
  });

  test("reads unknown-size attachments within the byte limit", async () => {
    const outcome = await readBoundedDataUrl("content://small.pdf", {
      fileSize: () => undefined,
      maxBytes: 4,
      fetchUri: async () => await Promise.resolve(new Response("1234")),
      readBlob: async () =>
        await Promise.resolve("data:application/pdf;base64,MTIzNA=="),
    });
    expect(outcome).toEqual({
      status: "ok",
      dataUrl: "data:application/pdf;base64,MTIzNA==",
    });
  });
});

describe("reading a file into the message", () => {
  test("counts a base64 payload's bytes", () => {
    expect(base64Bytes("")).toBe(0);
    expect(base64Bytes(btoa("a"))).toBe(1);
    expect(base64Bytes(btoa("ab"))).toBe(2);
    expect(base64Bytes(btoa("abc"))).toBe(3);
    expect(base64Bytes(btoa("hello world"))).toBe(11);
  });

  test("sends the bytes under the chat type, whatever type the reader guessed", () => {
    const read = readAttachment(
      reading("Draft.docx", DOCX_MIME_TYPE),
      `data:application/octet-stream;base64,${btoa("PK")}`,
    );
    expect(read).toEqual({
      ...reading("Draft.docx", DOCX_MIME_TYPE),
      size: 2,
      state: {
        status: "ready",
        dataUrl: `data:${DOCX_MIME_TYPE};base64,${btoa("PK")}`,
      },
    });
  });

  test("fails a read that gave no base64 data URL", () => {
    const pdf = reading("a.pdf", "application/pdf");
    expect(readAttachment(pdf, undefined)).toEqual({
      ...pdf,
      state: { status: "failed" },
    });
    expect(readAttachment(pdf, "data:application/pdf,%25PDF")).toEqual({
      ...pdf,
      state: { status: "failed" },
    });
  });

  test("refuses a file found too large once its bytes are counted", () => {
    const payload = "A".repeat(Math.ceil((CHAT_FILE_MAX_BYTES + 3) / 3) * 4);
    expect(
      readAttachment(
        reading("big.pdf", "application/pdf"),
        `data:application/pdf;base64,${payload}`,
      ),
    ).toBe("too-large");
  });
});

describe("sending files", () => {
  const ready = (name: string, mimeType: ChatAttachment["mimeType"]) =>
    ({
      ...reading(name, mimeType),
      size: 2,
      state: { status: "ready", dataUrl: `data:${mimeType};base64,QUI=` },
    }) satisfies ChatAttachment;

  test("waits until every file is read, and holds back a failed one", () => {
    expect(attachmentsSendable([])).toBe(true);
    expect(attachmentsSendable([ready("a.pdf", "application/pdf")])).toBe(true);
    expect(
      attachmentsSendable([
        ready("a.pdf", "application/pdf"),
        reading("b.pdf", "application/pdf"),
      ]),
    ).toBe(false);
    expect(
      attachmentsSendable([
        { ...reading("c.pdf", "application/pdf"), state: { status: "failed" } },
      ]),
    ).toBe(false);
  });

  test("builds the parts the web sends: an image or a document carrying its data URL", () => {
    expect(
      attachmentParts(
        readyFiles([
          ready("Stamp.png", "image/png"),
          ready("Lease.pdf", "application/pdf"),
        ]),
      ),
    ).toEqual([
      {
        type: "image",
        source: {
          type: "url",
          value: "data:image/png;base64,QUI=",
          mimeType: "image/png",
        },
        metadata: { filename: "Stamp.png" },
      },
      {
        type: "document",
        source: {
          type: "url",
          value: "data:application/pdf;base64,QUI=",
          mimeType: "application/pdf",
        },
        metadata: { filename: "Lease.pdf" },
      },
    ]);
  });

  test("tells a refused file from a failed send", () => {
    const answered = (status?: number, code?: string) =>
      ({
        error: new ApiRequestError({ message: "refused", status, code }),
        undelivered: "not_sent",
      }) as const;
    // The server's own words for a file it cannot anonymize, and for one it
    // or the model cannot read.
    const { earlier, sent } = CHAT_FILE_ANONYMIZATION_REFUSAL_CODE;
    expect(sendRefusal(answered(422, sent), true)).toBe(
      "file-not-anonymizable",
    );
    // The file of an earlier message is refused whatever this one carries.
    for (const withFiles of [false, true]) {
      expect(sendRefusal(answered(422, earlier), withFiles)).toBe(
        "earlier-file-not-anonymizable",
      );
    }
    for (const code of [
      CHAT_INPUT_REFUSAL_CODE.attachmentNoText,
      CHAT_INPUT_REFUSAL_CODE.documentUnsupported,
      CHAT_INPUT_REFUSAL_CODE.imageUnsupported,
      API_FILE_SECURITY_REJECTED_ERROR_CODE,
      ENCRYPTED_CONTENT_ERROR_CODE,
    ]) {
      expect(sendRefusal(answered(422, code), true)).toBe("file-refused");
    }
    // Any other 422 is not about the files, though the message has some.
    for (const code of [
      undefined,
      "of_a_newer_server",
      API_VALIDATION_ERROR_CODE,
      CHAT_INPUT_REFUSAL_CODE.toolsUnsupported,
    ]) {
      expect(sendRefusal(answered(422, code), true)).toBe("failed");
    }
    expect(sendRefusal(answered(400), true)).toBe("file-refused");
    expect(sendRefusal(answered(413), true)).toBe("file-refused");
    expect(sendRefusal(answered(503), true)).toBe("failed");
    expect(sendRefusal(answered(), true)).toBe("failed");
    // Without files the server refused the message itself.
    expect(sendRefusal(answered(422), false)).toBe("failed");
  });

  test.each([400, 413, 422, 409, 503, undefined])(
    "never calls a message that may have arrived refused (%p)",
    (status) => {
      const error = new ApiRequestError({ message: "refused", status });
      for (const withFiles of [false, true]) {
        for (const undelivered of ["unknown", null] as const) {
          const refusal = sendRefusal({ error, undelivered }, withFiles);
          expect(refusal).toMatchObject({ type: "unconfirmed" });
          // What was answered is what it would have been refused with.
          expect(answeredRefusal(refusal)).toBe(
            answeredRefusal(
              sendRefusal({ error, undelivered: "not_sent" }, withFiles),
            ),
          );
        }
      }
    },
  );

  test("says an anonymized message to the agent on the computer was refused for that", () => {
    const refused = {
      error: new ApiRequestError({
        message: "refused",
        status: 422,
        code: CHAT_LOCAL_RUN_ANONYMIZED_REFUSAL_CODE,
      }),
      undelivered: "not_sent",
    } as const;
    for (const withFiles of [false, true]) {
      expect(sendRefusal(refused, withFiles)).toBe(
        "local-run-not-anonymizable",
      );
    }
  });
});

describe("sending a refused draft as written", () => {
  test("is offered only where the agent on the computer refused it anonymized", () => {
    const refusals = {
      failed: false,
      "file-refused": false,
      "file-not-anonymizable": false,
      "earlier-file-not-anonymizable": false,
      "local-run-not-anonymizable": true,
      "reply-too-long": false,
      "reply-partial-not-taken": false,
      "reply-not-sent": false,
      "reply-unconfirmed": false,
      "reply-question-closed": false,
      "reply-secret-in-card": false,
    } as const satisfies Record<Exclude<SendRefusal, object>, boolean>;
    const isRefusal = (key: string): key is keyof typeof refusals =>
      key in refusals;
    for (const refusal of Object.keys(refusals).filter(isRefusal)) {
      expect(asWrittenGetsPast(refusal)).toBe(refusals[refusal]);
    }
    // The way on is the same where an earlier attempt may have arrived.
    for (const refusal of ["failed", "local-run-not-anonymizable"] as const) {
      expect(asWrittenGetsPast({ type: "unconfirmed", refusal })).toBe(
        refusals[refusal],
      );
    }
    expect(asWrittenGetsPast(undefined)).toBe(false);
    // A shared chat's refusal is not the computer's: sending as written does not help.
    expect(
      asWrittenGetsPast({
        type: "shared-chat",
        code: "chat_share_scope_locked",
        matters: [],
      }),
    ).toBe(false);
  });

  test("goes as written on an anonymized thread, and otherwise as the thread sends", () => {
    expect(
      sendsAnonymized({ mode: "as-written", threadAnonymized: true }),
    ).toBe(false);
    expect(sendsAnonymized({ mode: "as-thread", threadAnonymized: true })).toBe(
      true,
    );
    expect(
      sendsAnonymized({ mode: "as-thread", threadAnonymized: false }),
    ).toBe(false);
  });
});

describe("a draft sent while a turn waits on the member", () => {
  const text: ChatDraft = { text: "Use the 2024 lease.", files: [] };
  const withFile: ChatDraft = {
    text: "Use this lease.",
    files: [
      {
        name: "Lease.pdf",
        mimeType: "application/pdf",
        dataUrl: "data:application/pdf;base64,QUI=",
      },
    ],
  };

  test("steers the turn with text only", () => {
    expect(steersDraft(text)).toBe(true);
    expect(steersDraft(withFile)).toBe(false);
  });
});
