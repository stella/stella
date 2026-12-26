import { afterEach, describe, expect, test } from "bun:test";

import {
  compareSelectedMessage,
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
  const draft = (subject: string, ...emails: string[]) => ({
    subject: field(subject),
    to: field(
      emails.map((emailAddress) => ({ displayName: "", emailAddress })),
    ),
  });
  type Shown = Parameters<typeof compareSelectedMessage>[0];
  const shown: Shown = {
    bcc: [],
    cc: [],
    conversationId: "conversation-1",
    itemId: "item-1",
    mode: "read",
    subject: "Lease",
    to: [],
  };
  const shownDraft: Shown = {
    ...shown,
    conversationId: null,
    itemId: null,
    mode: "compose",
    to: [{ email: "tomas@example.com", name: "Tomas Berg" }],
  };

  test("tells the message shown from the one Outlook moved to", async () => {
    select({ conversationId: "conversation-1", itemId: "item-1", subject: "" });
    expect(await compareSelectedMessage(shown)).toBe("same");
    // Another message of the same conversation.
    select({ conversationId: "conversation-1", itemId: "item-2", subject: "" });
    expect(await compareSelectedMessage(shown)).toBe("other");
  });

  test("tells a message from a reply being written to it", async () => {
    select({
      ...draft("Lease", "tomas@example.com"),
      conversationId: "conversation-1",
    });
    expect(await compareSelectedMessage(shown)).toBe("other");
  });

  test("knows a draft without ids by its subject and recipients", async () => {
    select(draft("Lease", "tomas@example.com"));
    expect(await compareSelectedMessage(shownDraft)).toBe("same");
    select(draft("Lunch", "tomas@example.com"));
    expect(await compareSelectedMessage(shownDraft)).toBe("edited");
    select(draft("Lease", "tomas@example.com", "other@example.com"));
    expect(await compareSelectedMessage(shownDraft)).toBe("edited");
  });

  test("tells two replies in one conversation apart", async () => {
    select({
      ...draft("Lease", "other@example.com"),
      conversationId: "conversation-1",
    });
    expect(
      await compareSelectedMessage({
        ...shownDraft,
        conversationId: "conversation-1",
      }),
    ).toBe("edited");
  });

  test("keeps a draft that Outlook has just given its conversation", async () => {
    select({
      ...draft("Lease", "tomas@example.com"),
      conversationId: "conversation-1",
    });
    expect(await compareSelectedMessage(shownDraft)).toBe("same");
  });

  test("has nothing to act on with no message selected", async () => {
    select(null);
    expect(await compareSelectedMessage(shown)).toBe("other");
    expect(await compareSelectedMessage(shownDraft)).toBe("other");
  });

  test("lets the browser preview act on its sample email", async () => {
    expect(await compareSelectedMessage({ ...shown, mode: "browser" })).toBe(
      "same",
    );
  });
});
