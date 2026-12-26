import { afterEach, describe, expect, test } from "bun:test";

import {
  compareSelectedMessage,
  loadMailSnapshot,
  subscribeComposeFieldChanges,
} from "@/outlook";

type FakeItemOptions = {
  mode: "compose" | "read";
  supportedVersions: readonly string[];
};

const installFakeOffice = ({ mode, supportedVersions }: FakeItemOptions) => {
  const handlers = new Map<string, () => void>();
  const item = {
    addHandlerAsync: (eventType: string, handler: () => void) => {
      handlers.set(eventType, handler);
    },
    removeHandlerAsync: (eventType: string) => {
      handlers.delete(eventType);
    },
    // A compose item's fields are read asynchronously; a read item's are plain.
    subject:
      mode === "compose" ? { getAsync: () => undefined } : "Re: agreement",
  };
  Reflect.set(globalThis, "Office", {
    context: {
      mailbox: { item },
      requirements: {
        isSetSupported: (name: string, version: string) =>
          name === "Mailbox" && supportedVersions.includes(version),
      },
    },
    EventType: {
      AttachmentsChanged: "olkAttachmentsChanged",
      RecipientsChanged: "olkRecipientsChanged",
    },
    onReady: async () => await Promise.resolve(),
  });
  return handlers;
};

afterEach(() => {
  Reflect.deleteProperty(globalThis, "Office");
});

describe("subscribeComposeFieldChanges", () => {
  test("hears recipient and attachment edits while composing", () => {
    const handlers = installFakeOffice({
      mode: "compose",
      supportedVersions: ["1.7", "1.8"],
    });
    let calls = 0;
    const unsubscribe = subscribeComposeFieldChanges(() => {
      calls += 1;
    });

    expect([...handlers.keys()].toSorted()).toEqual([
      "olkAttachmentsChanged",
      "olkRecipientsChanged",
    ]);
    for (const handler of handlers.values()) {
      handler();
    }
    expect(calls).toBe(2);

    unsubscribe();
    expect(handlers.size).toBe(0);
  });

  test("listens only for the events the host supports", () => {
    const handlers = installFakeOffice({
      mode: "compose",
      supportedVersions: ["1.7"],
    });
    subscribeComposeFieldChanges(() => undefined);
    expect([...handlers.keys()]).toEqual(["olkRecipientsChanged"]);
  });

  test("does not listen on a read item", () => {
    const handlers = installFakeOffice({
      mode: "read",
      supportedVersions: ["1.7", "1.8"],
    });
    subscribeComposeFieldChanges(() => undefined);
    expect(handlers.size).toBe(0);
  });
});

describe("compareSelectedMessage", () => {
  const select = (item: Record<string, unknown> | null) => {
    Reflect.set(globalThis, "Office", {
      AsyncResultStatus: { Succeeded: "succeeded" },
      context: { mailbox: { item } },
      onReady: async () => await Promise.resolve(),
    });
  };
  const field = (value: unknown) => ({
    getAsync: (callback: (result: unknown) => void) =>
      callback({ status: "succeeded", value }),
  });
  type Recipient = { displayName: string; emailAddress: string };
  const TOMAS = {
    displayName: "Tomas Berg",
    emailAddress: "tomas@example.com",
  };
  const OTHER = { displayName: "Other", emailAddress: "other@example.com" };
  const draft = (subject: string, ...to: Recipient[]) => ({
    subject: field(subject),
    to: field(to),
  });
  type Shown = Parameters<typeof compareSelectedMessage>[0];
  const shown: Shown = {
    conversationId: "conversation-1",
    fieldsKey: "",
    itemId: "item-1",
    mode: "read",
  };
  /** A draft as the pane read it. */
  const showDraft = async (...to: Recipient[]) => {
    select({
      ...draft("Lease", ...to),
      body: {
        getAsync: (_type: string, callback: (result: unknown) => void) =>
          callback({ status: "succeeded", value: "" }),
      },
    });
    Reflect.set(
      Reflect.get(Reflect.get(globalThis, "Office"), "context").mailbox,
      "userProfile",
      { emailAddress: "" },
    );
    return await loadMailSnapshot("item-0");
  };
  const compare = async (message: Shown) =>
    (await compareSelectedMessage(message)).type;

  test("tells the message shown from the one Outlook moved to", async () => {
    select({ conversationId: "conversation-1", itemId: "item-1", subject: "" });
    expect(await compare(shown)).toBe("same");
    // Another message of the same conversation.
    select({ conversationId: "conversation-1", itemId: "item-2", subject: "" });
    expect(await compare(shown)).toBe("other");
  });

  test("tells a message from a reply being written to it", async () => {
    select({ ...draft("Lease", TOMAS), conversationId: "conversation-1" });
    expect(await compare(shown)).toBe("other");
  });

  test("knows a draft without ids by its subject and recipients", async () => {
    const shownDraft = await showDraft(TOMAS);
    select(draft("Lease", TOMAS));
    expect(await compare(shownDraft)).toBe("same");
    select(draft("Lunch", TOMAS));
    expect(await compare(shownDraft)).toBe("edited");
    select(draft("Lease", TOMAS, OTHER));
    expect(await compare(shownDraft)).toBe("edited");
  });

  test("takes recipients in any order, and by name before they resolve", async () => {
    const shownDraft = await showDraft(TOMAS, OTHER);
    select(draft("Lease", OTHER, TOMAS));
    expect(await compare(shownDraft)).toBe("same");

    const unresolved = { displayName: "Eva", emailAddress: "" };
    const shownUnresolved = await showDraft(unresolved);
    select(draft("Lease", unresolved));
    expect(await compare(shownUnresolved)).toBe("same");
    select(draft("Lease", { ...unresolved, displayName: "Adam" }));
    expect(await compare(shownUnresolved)).toBe("edited");
  });

  test("tells two replies in one conversation apart", async () => {
    const shownDraft = await showDraft(TOMAS);
    select({ ...draft("Lease", OTHER), conversationId: "conversation-1" });
    expect(
      await compare({ ...shownDraft, conversationId: "conversation-1" }),
    ).toBe("edited");
  });

  test("keeps a draft that Outlook has just given its conversation", async () => {
    const shownDraft = await showDraft(TOMAS);
    select({ ...draft("Lease", TOMAS), conversationId: "conversation-1" });
    expect(await compare(shownDraft)).toBe("same");
  });

  test("has nothing to act on with no message selected", async () => {
    const shownDraft = await showDraft(TOMAS);
    select(null);
    expect(await compare(shown)).toBe("other");
    expect(await compare(shownDraft)).toBe("other");
  });

  test("lets the browser preview act on its sample email", async () => {
    expect(await compare({ ...shown, mode: "browser" })).toBe("same");
  });
});
