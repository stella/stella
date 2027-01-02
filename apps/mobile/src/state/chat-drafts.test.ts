import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { ValiError } from "valibot";

import { assertProperty } from "@stll/property-testing";

import { createChatDrafts, type DraftStorage } from "./chat-drafts";
import { DRAFT_TAKEN, type ReturnDraft } from "./composer-drafts";
import { decodeDraftContent, encodeDraftContent } from "./draft-content";

const session = {
  serverUrl: "https://stella.example.com",
  userId: "person",
  signInId: "grant",
  refreshToken: "refresh",
  clientId: "client",
  issuer: "https://stella.example.com/auth",
  resource: "https://stella.example.com/v1",
  tokenEndpoint: "https://stella.example.com/token",
};
const target = { session, matterId: "matter", threadId: "thread" };

const device = () => {
  const files = new Map<string, Uint8Array>();
  const storage: DraftStorage = {
    read: async ({ owner, slot }) => {
      const file = files.get(owner + slot);
      return file ? decodeDraftContent(file) : "";
    },
    write: async ({ owner, slot }, text) => {
      if (text) {
        files.set(owner + slot, encodeDraftContent(text));
      } else {
        files.delete(owner + slot);
      }
    },
    forget: async (owner) => {
      for (const key of files.keys()) {
        if (key.startsWith(owner)) {
          files.delete(key);
        }
      }
    },
  };
  return { files, storage };
};

type Drafts = ReturnType<typeof createChatDrafts>;

const mount = async (
  drafts: Drafts,
  destination: Parameters<Drafts["open"]>[0],
) => {
  const editor = drafts.open(destination);
  const close = editor.subscribe(() => undefined);
  await drafts.settled();
  const ready = editor.snapshot() ?? panic("Draft owner was not loaded");
  return {
    ...editor,
    close,
    drafts: ready.drafts,
    accepted: ready.accepted,
    written: ready.written,
    text: () => ready.drafts.read().active.text,
  };
};

test("a restart restores exact Unicode text only to its grant, matter and conversation", async () => {
  const { storage } = device();
  const destinations = [
    target,
    { ...target, threadId: undefined },
    { ...target, matterId: undefined },
    { ...target, threadId: "another" },
    {
      ...target,
      session: { ...session, serverUrl: "https://other.example.com" },
    },
    { ...target, session: { ...session, userId: "other" } },
    { ...target, session: { ...session, signInId: "next" } },
  ];
  const drafts = createChatDrafts(storage);
  for (const [index, destination] of destinations.entries()) {
    const editor = await mount(drafts, destination);
    expect(editor.text()).toBe("");
    editor.drafts.setText(`${index} ${"📄 §".repeat(900)}\n`);
    editor.close();
  }
  await drafts.settled();
  const restarted = createChatDrafts(storage);
  for (const [index, destination] of destinations.entries()) {
    const editor = await mount(restarted, destination);
    expect(editor.text()).toBe(`${index} ${"📄 §".repeat(900)}\n`);
  }
});

test("a draft counts as written while the phone still has it", async () => {
  const { storage } = device();
  const drafts = createChatDrafts(storage);
  const fresh = { ...target, fresh: true };
  const below = await mount(drafts, { ...fresh, threadId: "below" });
  below.drafts.setText("dictated");
  expect(await below.written()).toBe(true);

  // Another new chat of the matter takes the draft they share.
  const above = await mount(drafts, { ...fresh, threadId: "above" });
  below.drafts.setText("dictated again");
  above.drafts.setText("shared");
  expect(await below.written()).toBe(false);
  expect(await above.written()).toBe(true);

  // An edit below goes to its own conversation, which no start finds again.
  below.drafts.setText("dictated once more");
  expect(await below.written()).toBe(false);
  below.accepted();
  expect(await below.written()).toBe(true);

  // Once the share is gone, the draft is free for the one below.
  const other = await mount(drafts, { ...fresh, threadId: "other" });
  above.drafts.setText("");
  other.drafts.setText("dictated here");
  expect(await other.written()).toBe(true);
  expect(
    (
      await mount(createChatDrafts(storage), { ...fresh, threadId: "next" })
    ).text(),
  ).toBe("dictated here");
});

test("clearing after a send wins over a delayed write and a remount", async () => {
  const { storage, files } = device();
  const pending = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  const drafts = createChatDrafts({
    ...storage,
    write: async (destination, text) => {
      started.resolve(undefined);
      await pending.promise;
      await storage.write(destination, text);
    },
  });
  const first = await mount(drafts, target);
  first.drafts.setText("sending");
  await started.promise;
  first.drafts.setText("");
  first.close();
  const reopened = mount(drafts, target);
  pending.resolve(undefined);
  const next = await reopened;
  expect(next.text()).toBe("");
  expect(files.size).toBe(0);
  next.drafts.setText("new text");
  first.drafts.handBack("refused");
  await drafts.settled();
  const after = await mount(createChatDrafts(storage), target);
  expect(after.text()).toBe("new text");
  expect(after.drafts.read().pending).toEqual([
    { text: "refused", attachments: [] },
  ]);
});

test("a late refusal survives navigation, but cannot recreate signed-out drafts", async () => {
  const { storage, files } = device();
  const drafts = createChatDrafts(storage);
  const editor = await mount(drafts, target);
  editor.close();
  editor.drafts.handBack("returned");
  await drafts.settled();
  expect((await mount(drafts, target)).drafts.read().pending).toEqual([
    { text: "returned", attachments: [] },
  ]);
  const ending = drafts.forget("ended", session);
  editor.drafts.handBack("too late");
  await ending;
  await drafts.settled();
  expect(files.size).toBe(0);
  expect(editor.snapshot()).toBeUndefined();
});

test("read and write failures remain distinct from an empty saved draft", async () => {
  const { storage } = device();
  const failed = async (): Promise<never> =>
    await Promise.reject(new TypeError("storage unavailable"));
  const drafts = createChatDrafts({ ...storage, write: failed });
  const editor = await mount(drafts, target);
  expect(editor.snapshot()?.storage).toBe("available");
  editor.drafts.setText("still editable");
  await drafts.settled();
  expect(editor.text()).toBe("still editable");
  expect(editor.snapshot()?.storage).toBe("failed");
});

test("an unreadable draft survives new input and clearing", async () => {
  const { storage } = device();
  const first = createChatDrafts(storage);
  (await mount(first, target)).drafts.setText("original");
  await first.settled();
  const locked = createChatDrafts({
    ...storage,
    read: async () => await Promise.reject(new TypeError("locked")),
  });
  const editor = await mount(locked, target);
  expect(editor.snapshot()?.storage).toBe("unreadable");
  editor.drafts.setText("imported");
  await locked.settled();
  editor.drafts.setText("");
  await locked.settled();
  expect((await mount(createChatDrafts(storage), target)).text()).toBe(
    "original",
  );
});

test("a damaged draft starts empty and the next one replaces it", async () => {
  const { storage } = device();
  const first = createChatDrafts(storage);
  (await mount(first, target)).drafts.setText("lost");
  await first.settled();
  const damaged = createChatDrafts({
    ...storage,
    read: async () => await Promise.resolve({ type: "damaged" } as const),
  });
  const editor = await mount(damaged, target);
  expect(editor.snapshot()?.storage).toBe("available");
  expect(editor.text()).toBe("");
  editor.drafts.setText("written after");
  await damaged.settled();
  expect((await mount(createChatDrafts(storage), target)).text()).toBe(
    "written after",
  );
});

test("sign-out drains an in-flight save before deleting the grant and blocks subsequent writes", async () => {
  const { storage, files } = device();
  const started = Promise.withResolvers<undefined>();
  const pending = Promise.withResolvers<undefined>();
  const drafts = createChatDrafts({
    ...storage,
    write: async (destination, text) => {
      started.resolve(undefined);
      await pending.promise;
      await storage.write(destination, text);
    },
  });
  const first = await mount(drafts, target);
  first.drafts.setText("unsent");
  await started.promise;
  const ending = drafts.forget("signed-out", session);
  first.drafts.setText("late update");
  pending.resolve(undefined);
  await ending;
  await drafts.settled();
  expect(files.size).toBe(0);
  expect(first.snapshot()).toBeUndefined();
});

test("a fresh conversation moves the next draft to its named thread only on acceptance", async () => {
  const { storage } = device();
  const drafts = createChatDrafts(storage);
  const editor = await mount(drafts, { ...target, fresh: true });
  editor.drafts.setText("first");
  const refusal = Promise.withResolvers<ReturnDraft>();
  editor.drafts.submit(
    editor.drafts.read().active,
    (_draft, reject) => {
      refusal.resolve(reject);
      return DRAFT_TAKEN;
    },
    "as-thread",
  );
  editor.drafts.setText("second");
  const reject = await refusal.promise;
  reject("failed");
  await drafts.settled();
  const scratch = { ...target, threadId: undefined };
  const restored = await mount(createChatDrafts(storage), scratch);
  expect(restored.text()).toBe("second");
  expect(restored.drafts.read().pending).toEqual([
    { text: "first", attachments: [] },
  ]);
  editor.drafts.edit(
    editor.drafts.read().pending.at(0) ?? panic("Missing returned message"),
  );
  editor.drafts.submit(
    editor.drafts.read().active,
    () => DRAFT_TAKEN,
    "as-thread",
  );
  editor.accepted();
  editor.close();
  await drafts.settled();
  const reopened = createChatDrafts(storage);
  expect((await mount(reopened, scratch)).drafts.read().pending).toEqual([]);
  expect((await mount(reopened, target)).drafts.read().pending).toEqual([
    { text: "second", attachments: [] },
  ]);
});

const SHARE_OWNERSHIP =
  "a reply to an earlier send leaves every later share recoverable";

describe("a share opened in a new conversation over one still being sent", () => {
  const scratch = { ...target, threadId: undefined };
  const SHARED = "https://eur-lex.europa.eu/eli/reg/2016/679/oj";
  const send = (editor: Awaited<ReturnType<typeof mount>>) =>
    editor.drafts.submit(
      editor.drafts.read().active,
      () => DRAFT_TAKEN,
      "as-thread",
    );
  /** Everything a new conversation finds after a restart. */
  const restored = async (storage: DraftStorage) => {
    const { active, pending } = (
      await mount(createChatDrafts(storage), scratch)
    ).drafts.read();
    return [active, ...pending].map(({ text }) => text);
  };
  const openShare = async (drafts: Drafts) => {
    const shared = await mount(drafts, {
      ...target,
      threadId: "shared",
      fresh: true,
    });
    shared.drafts.receiveShare({ text: SHARED, attachments: [] });
    return shared;
  };

  test(SHARE_OWNERSHIP, async () => {
    await assertProperty(
      SHARE_OWNERSHIP,
      fc.property(
        fc.array(
          fc.constantFrom(
            "accept",
            "share",
            "edit earlier",
            "close share",
            "flush",
            "refuse",
          ),
          { maxLength: 16 },
        ),
        async (steps) => {
          const { storage } = device();
          const drafts = createChatDrafts(storage);
          const first = await mount(drafts, { ...target, fresh: true });
          first.drafts.setText("sent");
          expect(send(first)).toBe(true);
          const shared = await openShare(drafts);
          const expected = [SHARED];
          let open = true;
          let reply: "accept" | "refuse" | undefined;
          let next = "";
          for (const [index, step] of steps.entries()) {
            if (step === "share" && open) {
              const text = `link ${index}`;
              shared.drafts.receiveShare({ text, attachments: [] });
              expected.push(text);
            } else if (step === "close share" && open) {
              shared.close();
              open = false;
            } else if (step === "edit earlier") {
              next = `follow-up ${index}`;
              first.drafts.setText(next);
            } else if (step === "flush") {
              await drafts.settled();
            } else if (!reply && (step === "accept" || step === "refuse")) {
              reply = step;
              if (step === "accept") {
                first.accepted();
              } else {
                first.drafts.handBack("sent");
              }
            }
          }
          await drafts.settled();
          expect(await restored(storage)).toEqual(expected);
          const thread = await mount(createChatDrafts(storage), target);
          expect(thread.text()).toBe(next);
          expect(thread.drafts.read().pending.map(({ text }) => text)).toEqual(
            reply === "refuse" ? ["sent"] : [],
          );
        },
      ),
    );
  });

  test("the share outlives the earlier message's acceptance", async () => {
    const { storage } = device();
    const drafts = createChatDrafts(storage);
    const first = await mount(drafts, { ...target, fresh: true });
    first.drafts.setText("first");
    expect(send(first)).toBe(true);
    const shared = await openShare(drafts);
    first.accepted();
    await drafts.settled();
    expect(shared.text()).toBe(SHARED);
    expect(await restored(storage)).toEqual([SHARED]);
  });

  test("the share, left unsent, outlives a send from the conversation below", async () => {
    const { storage } = device();
    const drafts = createChatDrafts(storage);
    const first = await mount(drafts, { ...target, fresh: true });
    first.drafts.setText("first");
    const shared = await openShare(drafts);
    shared.close();
    expect(send(first)).toBe(true);
    first.accepted();
    await drafts.settled();
    expect(await restored(storage)).toContain(SHARED);
  });

  test("a sent share leaves the scratch draft to the conversation below", async () => {
    const { storage } = device();
    const drafts = createChatDrafts(storage);
    const first = await mount(drafts, { ...target, fresh: true });
    const shared = await openShare(drafts);
    expect(send(shared)).toBe(true);
    first.drafts.setText("written later");
    shared.accepted();
    await drafts.settled();
    expect(await restored(storage)).toEqual(["written later"]);
  });

  test("an earlier acceptance respects a share still being written", async () => {
    const { storage } = device();
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const drafts = createChatDrafts({
      ...storage,
      write: async (destination, content) => {
        if (content === SHARED) {
          started.resolve(undefined);
          await release.promise;
        }
        await storage.write(destination, content);
      },
    });
    const first = await mount(drafts, { ...target, fresh: true });
    first.drafts.setText("sent");
    expect(send(first)).toBe(true);
    const shared = await openShare(drafts);
    await started.promise;
    shared.close();
    first.accepted();
    first.drafts.setText("next");
    release.resolve(undefined);
    await drafts.settled();
    expect(await restored(storage)).toEqual([SHARED]);
    expect((await mount(createChatDrafts(storage), target)).text()).toBe(
      "next",
    );
  });

  test("a message refused after its conversation closed joins the share", async () => {
    const { storage } = device();
    const drafts = createChatDrafts(storage);
    const first = await mount(drafts, { ...target, fresh: true });
    first.close();
    await openShare(drafts);
    first.drafts.handBack("refused");
    await drafts.settled();
    expect(await restored(storage)).toEqual([SHARED, "refused"]);
  });
});

test("plain saved text remains opaque even if it matches the structured draft shape", () => {
  const literal = JSON.stringify({ text: "question", pending: ["another"] });
  expect(decodeDraftContent(new TextEncoder().encode(literal))).toBe(literal);
  expect(() => decodeDraftContent(new Uint8Array([255, 0]))).toThrow(ValiError);
});

describe("whether a conversation has an accepted message", () => {
  const started = { ...target, fresh: true };

  test("one opened as new counts as started here until its first is accepted, however often it opens", async () => {
    const drafts = createChatDrafts(device().storage);
    expect(drafts.isStartedHere(started)).toBe(true);
    const first = await mount(drafts, started);
    expect(drafts.isStartedHere(started)).toBe(true);
    first.accepted();
    first.close();
    expect(drafts.isStartedHere(started)).toBe(false);
    await mount(drafts, started);
    expect(drafts.isStartedHere(started)).toBe(false);
    expect(drafts.isStartedHere({ ...started, threadId: "another" })).toBe(
      true,
    );
  });

  test("one opened from anywhere else is never started here", () => {
    expect(createChatDrafts(device().storage).isStartedHere(target)).toBe(
      false,
    );
  });

  test("an answer after the session ended keeps nothing of it", async () => {
    const drafts = createChatDrafts(device().storage);
    const first = await mount(drafts, started);
    await drafts.forget("signed-out", session);
    first.accepted();
    expect(drafts.isStartedHere(started)).toBe(true);
  });
});
