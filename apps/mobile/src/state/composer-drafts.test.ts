import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { readyFiles } from "./chat-attachments";
import type {
  ChatAttachment,
  ChatDraft,
  SendRefusal,
} from "./chat-attachments";
import { createComposerDrafts, DRAFT_TAKEN } from "./composer-drafts";
import type { ComposerDrafts, ReturnDraft, TakeDraft } from "./composer-drafts";

const attachment = (name: string): ChatAttachment => ({
  id: name,
  uri: `file:///${name}`,
  name,
  mimeType: "application/pdf",
  size: 3,
  state: { status: "ready", dataUrl: "data:application/pdf;base64,YWJj" },
});

function submitDeferred(drafts: ComposerDrafts) {
  const request = Promise.withResolvers<ChatDraft>();
  const returned = Promise.withResolvers<ReturnDraft>();
  const take: TakeDraft = (message, onRefused) => {
    request.resolve(message);
    returned.resolve(onRefused);
    return DRAFT_TAKEN;
  };
  expect(drafts.submit(drafts.read().active, take, "as-thread")).toBe(true);
  return {
    request: request.promise,
    refuse: async (reason: SendRefusal) => {
      const onRefused = await returned.promise;
      onRefused(reason);
    },
  };
}

function editNext(drafts: ComposerDrafts) {
  drafts.edit(drafts.read().pending.at(0) ?? panic("Missing draft"));
}

describe("thread composer handoff", () => {
  for (const newer of [
    { text: "later", attachments: [] },
    { text: "", attachments: [attachment("new.pdf")] },
    { text: "later", attachments: [attachment("new.pdf")] },
    { text: "", attachments: [] },
  ]) {
    test(`keeps both messages when the next draft has ${newer.text.length} characters and ${newer.attachments.length} files`, async () => {
      const drafts = createComposerDrafts(" original ");
      const files = [attachment("first.pdf")];
      drafts.setFiles(files);
      const send = submitDeferred(drafts);
      expect(await send.request).toEqual({
        text: "original",
        files: readyFiles(files),
      });
      drafts.setText(newer.text);
      drafts.setFiles(newer.attachments);
      await send.refuse("file-refused");
      expect(drafts.read().active).toEqual(newer);
      editNext(drafts);
      expect(drafts.read().active).toEqual({
        text: " original ",
        attachments: files,
        refusal: "file-refused",
      });
      const retry = submitDeferred(drafts);
      expect(await retry.request).toEqual(await send.request);
      if (newer.text !== "" || newer.attachments.length > 0) {
        editNext(drafts);
      }
      expect(drafts.read().active).toEqual(newer);
      expect(drafts.read().pending).toEqual([]);
    });
  }

  test("a draft that is not taken stays in the box and says why, until it changes", () => {
    const drafts = createComposerDrafts("too long");
    expect(
      drafts.submit(drafts.read().active, () => "reply-too-long", "as-thread"),
    ).toBe(false);
    expect(drafts.read()).toMatchObject({
      active: { text: "too long", refusal: "reply-too-long" },
      pending: [],
    });
    drafts.setText("short");
    expect(drafts.read().active.refusal).toBeUndefined();
  });

  test("binds the unmasked retry to its own unchanged message across out-of-order refusals", async () => {
    const drafts = createComposerDrafts("first");
    const first = submitDeferred(drafts);
    drafts.setText("second");
    const second = submitDeferred(drafts);
    await second.refuse("local-run-not-anonymizable");
    await first.refuse("failed");
    const sent: string[] = [];
    const send: TakeDraft = ({ text }, _refused, mode) => {
      sent.push(text, mode);
      return "local-run-not-anonymizable";
    };
    editNext(drafts);
    const allowed = drafts.read().active;
    drafts.submit(allowed, send, "as-written");
    expect(drafts.read().active).toEqual(allowed);
    editNext(drafts);
    drafts.submit(allowed, send, "as-written");
    drafts.submit(drafts.read().active, send, "as-written");
    editNext(drafts);
    drafts.setText("changed");
    drafts.submit(drafts.read().active, send, "as-written");
    expect(sent).toEqual(["second", "as-written"]);
  });

  test("a declined pick preserves unmasked retry only for unchanged content", async () => {
    const drafts = createComposerDrafts("same text");
    const file = attachment("file.pdf");
    drafts.setFiles([file]);
    await submitDeferred(drafts).refuse("local-run-not-anonymizable");
    editNext(drafts);
    const original = drafts.read().active;
    drafts.setFiles([file]);
    drafts.setText(original.text);
    expect(drafts.read().active).toBe(original);
    expect(original.refusal).toBe("local-run-not-anonymizable");
    drafts.setFiles([attachment("replacement.pdf")]);
    expect(drafts.read().active.refusal).toBeUndefined();
    expect(
      drafts.submit(drafts.read().active, () => DRAFT_TAKEN, "as-written"),
    ).toBe(false);
  });

  for (const text of ["", "shared link"]) {
    test(`an incoming share with ${text.length} characters remains separate from text typed during loading`, async () => {
      const drafts = createComposerDrafts();
      const load = Promise.withResolvers<ChatAttachment>();
      const importing = drafts.importFiles(async () =>
        drafts.receiveShare({ text, attachments: [await load.promise] }),
      );
      drafts.setText("independent question");
      load.resolve(attachment("shared.pdf"));
      await importing;
      expect(drafts.read().active).toEqual({
        text: "independent question",
        attachments: [],
      });
      editNext(drafts);
      expect(drafts.read().active).toEqual({
        text,
        attachments: [attachment("shared.pdf")],
      });
    });
  }

  test("a pending picker keeps the incoming file with its own text", async () => {
    const drafts = createComposerDrafts("current");
    drafts.handBack("queued");
    const picker = Promise.withResolvers<ChatAttachment>();
    const importing = drafts.importFiles(async () => {
      drafts.setFiles([await picker.promise]);
    });
    editNext(drafts);
    expect(
      drafts.submit(drafts.read().active, () => DRAFT_TAKEN, "as-thread"),
    ).toBe(false);
    picker.resolve(attachment("current.pdf"));
    await importing;
    editNext(drafts);
    expect(drafts.read().active).toEqual({ text: "queued", attachments: [] });
    editNext(drafts);
    expect(drafts.read().active).toEqual({
      text: "current",
      attachments: [attachment("current.pdf")],
    });
  });

  test("a late refusal outlives a composer mount and stays with the original thread", async () => {
    const a = createComposerDrafts("same");
    let renders = 0;
    const unmount = a.subscribe(() => {
      renders += 1;
    });
    const send = submitDeferred(a);
    unmount();
    const b = createComposerDrafts("same");
    const before = b.read();
    await send.refuse("failed");
    expect(b.read()).toBe(before);
    expect(renders).toBe(1);
    editNext(a);
    expect(a.read().active.text).toBe("same");
  });
});
