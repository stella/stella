import { expect, test } from "bun:test";

import { CHAT_CONTEXT_FILE_MAX_BYTES } from "@stll/chat-limits";

import {
  CHAT_FILE_REFUSAL,
  CHAT_FILES_PER_MESSAGE,
  takeChatFiles,
} from "@/components/chat/chat-files";

const pdf = (name: string, size = 10) => {
  const file = new File(["contract"], name, { type: "application/pdf" });
  Object.defineProperty(file, "size", { value: size });
  return file;
};

test("every file is either attached or refused with its reason", () => {
  const taken = takeChatFiles({
    current: [],
    files: [
      pdf("lease.pdf"),
      pdf("scan.pdf", CHAT_CONTEXT_FILE_MAX_BYTES + 1),
      new File(["x"], "setup.exe", { type: "application/x-msdownload" }),
    ],
  });
  expect(taken.attachments.map(({ filename }) => filename)).toEqual([
    "lease.pdf",
  ]);
  expect(taken.refusals).toEqual([
    CHAT_FILE_REFUSAL.tooLarge,
    CHAT_FILE_REFUSAL.unreadable,
  ]);
});

test("the message's limit counts the files it already carries, not its pasted texts", () => {
  const { attachments: current } = takeChatFiles({
    current: [],
    files: [pdf("lease.pdf")],
  });
  const taken = takeChatFiles({
    current: [
      ...current,
      { type: "pasted_text", id: "note", text: "A long paste" },
    ],
    files: Array.from({ length: CHAT_FILES_PER_MESSAGE }, (_, index) =>
      pdf(`annex-${index}.pdf`),
    ),
  });
  expect(taken.attachments).toHaveLength(CHAT_FILES_PER_MESSAGE - 1);
  expect(taken.refusals).toEqual([CHAT_FILE_REFUSAL.tooMany]);
});
