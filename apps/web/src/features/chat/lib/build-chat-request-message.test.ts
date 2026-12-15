import { isPanic } from "better-result";
import { describe, expect, expectTypeOf, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { buildChatRequestMessage } from "@/features/chat/lib/build-chat-request-message";
import { ChatAttachmentReadError } from "@/features/chat/lib/chat-attachment-read-error";
import en from "@/i18n/langs/en.json";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import type { SafeId } from "@/lib/safe-id";

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;

describe("chat request message building", () => {
  test("uses a stella chat message id for text-only TanStack sends", async () => {
    const message = (
      await buildChatRequestMessage({
        files: [],
        html: "<p>ahoj</p>",
      })
    ).unwrap();

    expectTypeOf(message.id).toEqualTypeOf<SafeId<"chatMessage">>();
    expect(message.id).toMatch(UUID_PATTERN);
    expect(message.id.startsWith("msg-")).toBe(false);
    expect(message.content).toBe("<p>ahoj</p>");
  });
});

test("sends pasted text as a native text attachment without normalizing it", async () => {
  const text = " \r\n<b>Literal text</b>\n\t  ";
  const message = (
    await buildChatRequestMessage({
      files: [{ type: "pasted_text", id: "paste", text }],
      html: "<p>Read this</p>",
    })
  ).unwrap();
  expect(message.content).toEqual([
    { type: "text", content: "<p>Read this</p>" },
    { type: "text", content: text, metadata: { type: "pasted_text" } },
  ]);
  const attachmentOnly = (
    await buildChatRequestMessage({
      files: [{ type: "pasted_text", id: "paste", text }],
      html: "",
    })
  ).unwrap();
  expect(attachmentOnly.content).toEqual([
    { type: "text", content: text, metadata: { type: "pasted_text" } },
  ]);
});

test("sends a file the server already stores by reference, never inline", async () => {
  const url = "stella://file::00000000-0000-7000-8000-0000000000f1";
  const message = (
    await buildChatRequestMessage({
      files: [
        {
          type: "stored_file",
          filename: "lease.pdf",
          id: "stored",
          mimeType: "application/pdf",
          url,
        },
      ],
      html: "<p>Again</p>",
    })
  ).unwrap();
  expect(message.content).toEqual([
    { type: "text", content: "<p>Again</p>" },
    {
      type: "document",
      source: { type: "url", value: url, mimeType: "application/pdf" },
      metadata: { filename: "lease.pdf" },
    },
  ]);
});

type ReaderOutcome =
  | { type: "load"; result: string | ArrayBuffer | null }
  | { type: "error" | "abort"; error: DOMException };

/**
 * Stands in for the browser's FileReader, which Bun does not provide, and
 * answers `readAsDataURL` with the given outcome the way the browser does:
 * after the call returns, through the reader's own events.
 */
const withFileReader = async <T>(
  outcome: ReaderOutcome,
  run: () => Promise<T>,
): Promise<T> => {
  class ScriptedFileReader extends EventTarget {
    error: DOMException | null = null;
    result: string | ArrayBuffer | null = null;
    readAsDataURL(): void {
      if (outcome.type === "load") {
        this.result = outcome.result;
      } else {
        this.error = outcome.error;
      }
      queueMicrotask(() => {
        this.dispatchEvent(new Event(outcome.type));
      });
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "FileReader");
  Object.defineProperty(globalThis, "FileReader", {
    configurable: true,
    value: ScriptedFileReader,
    writable: true,
  });
  try {
    return await run();
  } finally {
    if (original === undefined) {
      Reflect.deleteProperty(globalThis, "FileReader");
    } else {
      Object.defineProperty(globalThis, "FileReader", original);
    }
  }
};

const pickedFileDraft = {
  files: [
    {
      type: "file" as const,
      id: "picked",
      file: new File(["bytes"], "contract.pdf"),
      filename: "contract.pdf",
      mimeType: "application/pdf",
    },
  ],
  html: "<p>Summarize this</p>",
};

describe("a file picked in the composer", () => {
  test("goes inline as the data URL the browser read", async () => {
    const dataUrl = "data:application/pdf;base64,Ynl0ZXM=";
    const message = (
      await withFileReader(
        { type: "load", result: dataUrl },
        async () => await buildChatRequestMessage(pickedFileDraft),
      )
    ).unwrap();
    expect(message.content).toEqual([
      { type: "text", content: "<p>Summarize this</p>" },
      {
        type: "document",
        source: { type: "url", value: dataUrl, mimeType: "application/pdf" },
        metadata: { filename: "contract.pdf" },
      },
    ]);
  });

  test.each([
    // What the browser answers for a file moved or changed on disk after it was picked.
    {
      type: "error",
      error: new DOMException("File read failed", "NotReadableError"),
    },
    // A read the browser stops before it finishes.
    {
      type: "abort",
      error: new DOMException("File read aborted", "AbortError"),
    },
  ] as const)(
    "that the browser cannot read ($type) refuses the send with a message to attach it again",
    async (outcome) => {
      const readFailure = outcome.error;
      const message = await withFileReader(
        outcome,
        async () => await buildChatRequestMessage(pickedFileDraft),
      );
      if (!message.isErr()) {
        throw new TypeError("Expected the send to be refused");
      }
      if (!ChatAttachmentReadError.is(message.error)) {
        throw new TypeError("Expected an unreadable attachment");
      }
      expect(message.error.cause).toBe(readFailure);
      expect(userErrorFromThrown(message.error, "Fallback")).toBe(
        en.chat.sendErrorAttachmentUnreadable,
      );
    },
  );

  test("read as anything but a data URL string is an invariant violation", async () => {
    const thrown = await rejectionOf(
      withFileReader(
        { type: "load", result: new ArrayBuffer(1) },
        async () => await buildChatRequestMessage(pickedFileDraft),
      ),
    );
    expect(isPanic(thrown)).toBe(true);
  });
});
