import { expect, test } from "bun:test";

import { createChatDrafts, type DraftStorage } from "./chat-drafts";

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
  const files = new Map<string, string>();
  const storage: DraftStorage = {
    read: async ({ owner, slot }) => files.get(owner + slot) ?? "",
    write: async ({ owner, slot }, text) => {
      if (text) {
        files.set(owner + slot, text);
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
  return { ...editor, close };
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
    expect(editor.snapshot()?.text).toBe("");
    editor.change(`${index} ${"📄 §".repeat(900)}\n`);
    editor.close();
  }
  await drafts.settled();
  const restarted = createChatDrafts(storage);
  for (const [index, destination] of destinations.entries()) {
    const editor = await mount(restarted, destination);
    expect(editor.snapshot()?.text).toBe(`${index} ${"📄 §".repeat(900)}\n`);
  }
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
  first.change("sending");
  await started.promise;
  first.change("");
  first.close();
  const reopened = mount(drafts, target);
  pending.resolve(undefined);
  const next = await reopened;
  expect(next.snapshot()?.text).toBe("");
  expect(files.size).toBe(0);
  next.change("new text");
  first.change((text) => `refused\n${text}`);
  await drafts.settled();
  expect(
    (await mount(createChatDrafts(storage), target)).snapshot()?.text,
  ).toBe("refused\nnew text");
});

test("a late refusal survives navigation, but cannot recreate signed-out drafts", async () => {
  const { storage, files } = device();
  const drafts = createChatDrafts(storage);
  const editor = await mount(drafts, target);
  editor.close();
  editor.change(() => "returned");
  await drafts.settled();
  expect((await mount(drafts, target)).snapshot()?.text).toBe("returned");
  const ending = drafts.forget("ended", session);
  editor.change(() => "too late");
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
  editor.change("still editable");
  await drafts.settled();
  expect(editor.snapshot()).toEqual({
    text: "still editable",
    storage: "failed",
  });
});

test("an unreadable draft survives new input and clearing", async () => {
  const { storage } = device();
  const first = createChatDrafts(storage);
  (await mount(first, target)).change("original");
  await first.settled();
  const locked = createChatDrafts({
    ...storage,
    read: async () => await Promise.reject(new TypeError("locked")),
  });
  const editor = await mount(locked, target);
  expect(editor.snapshot()?.storage).toBe("unreadable");
  editor.change("imported");
  await locked.settled();
  editor.change("");
  await locked.settled();
  expect(
    (await mount(createChatDrafts(storage), target)).snapshot()?.text,
  ).toBe("original");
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
  first.change("unsent");
  await started.promise;
  const ending = drafts.forget("signed-out", session);
  first.change("late update");
  pending.resolve(undefined);
  await ending;
  await drafts.settled();
  expect(files.size).toBe(0);
  expect(first.snapshot()).toBeUndefined();
});
