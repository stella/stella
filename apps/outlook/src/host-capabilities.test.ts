// The task pane against fake Outlook hosts at the API levels it meets in the
// field: Mailbox 1.5 (Exchange Server on-premises), 1.7, 1.8 and 1.14, with
// and without DialogOrigin 1.1. Like the real office.js, the fake defines
// every method whatever the host level, so only the requirement check keeps
// a call from reaching a host that cannot answer it.

import { afterEach, describe, expect, test } from "bun:test";

import { SignInError } from "@/lib/oauth/errors";
import { getSignInDialogCapability } from "@/lib/office";
import { openOfficeSignInDialog } from "@/lib/office-dialog";
import {
  currentSelection,
  loadMailSnapshot,
  placeDraft,
  readMessageMime,
  subscribeComposeFieldChanges,
} from "@/outlook";

type MailboxLevel = "1.5" | "1.7" | "1.8" | "1.14";

type FakeHost = {
  /** Calls that reached the host, by method name. */
  calls: string[];
  /** Compose-field events the pane listens for. */
  handlers: Map<string, () => void>;
};

type FakeHostOptions = {
  attachments?: readonly { isInline: boolean; name: string }[];
  dialogOrigin?: boolean;
  mailbox: MailboxLevel;
  mode: "compose" | "read";
  /** Methods missing although the host reports their requirement set. */
  missing?: readonly string[];
};

const versionAtMost = (version: string, max: string): boolean => {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const [maxMajor = 0, maxMinor = 0] = max.split(".").map(Number);
  return major < maxMajor || (major === maxMajor && minor <= maxMinor);
};

const succeeded = (value: unknown) => ({ status: "succeeded", value });

const installFakeHost = ({
  attachments = [],
  dialogOrigin = true,
  mailbox,
  mode,
  missing = [],
}: FakeHostOptions): FakeHost => {
  const calls: string[] = [];
  const handlers = new Map<string, () => void>();
  const record =
    <Args extends unknown[]>(
      name: string,
      run: (...args: Args) => void,
    ): ((...args: Args) => void) =>
    (...args) => {
      calls.push(name);
      run(...args);
    };
  const asyncValue = (name: string, value: unknown) => ({
    getAsync: record(name, (callback: (result: unknown) => void) =>
      callback(succeeded(value)),
    ),
  });
  const details = attachments.map(({ isInline, name }, index) => ({
    attachmentType: "file",
    contentType: "application/pdf",
    id: `attachment-${String(index)}`,
    isInline,
    name,
    size: 4,
  }));

  const item: Record<string, unknown> = {
    addHandlerAsync: record(
      "addHandlerAsync",
      (eventType: string, handler: () => void) => {
        handlers.set(eventType, handler);
      },
    ),
    body: {
      getAsync: record(
        "body.getAsync",
        (coercion: string, callback: (result: unknown) => void) =>
          callback(succeeded(coercion === "html" ? "<p>Hi</p>" : "Hi")),
      ),
      prependAsync: record(
        "body.prependAsync",
        (_text: string, _options: unknown, callback: (r: unknown) => void) =>
          callback(succeeded(undefined)),
      ),
    },
    conversationId: "conversation-1",
    displayReplyForm: record("displayReplyForm", () => undefined),
    getAsFileAsync: record(
      "getAsFileAsync",
      (callback: (result: unknown) => void) =>
        callback(succeeded(btoa("Message-ID: <m@example.test>\r\n"))),
    ),
    getAttachmentContentAsync: record(
      "getAttachmentContentAsync",
      (_id: string, callback: (result: unknown) => void) =>
        callback(succeeded({ content: btoa("%PDF"), format: "base64" })),
    ),
    getAttachmentsAsync: record(
      "getAttachmentsAsync",
      (callback: (result: unknown) => void) => callback(succeeded(details)),
    ),
    internetMessageId: "<m@example.test>",
    itemId: "item-1",
    removeHandlerAsync: record("removeHandlerAsync", (eventType: string) => {
      handlers.delete(eventType);
    }),
  };
  if (mode === "read") {
    Object.assign(item, {
      attachments: details,
      dateTimeCreated: new Date("2026-12-01T09:00:00Z"),
      from: { displayName: "Client", emailAddress: "client@example.test" },
      normalizedSubject: "Agreement",
      subject: "Re: Agreement",
      to: [{ displayName: "Lawyer", emailAddress: "lawyer@example.test" }],
    });
  } else {
    Object.assign(item, {
      bcc: asyncValue("bcc.getAsync", []),
      cc: asyncValue("cc.getAsync", []),
      from: asyncValue("from.getAsync", {
        displayName: "Lawyer",
        emailAddress: "lawyer@example.test",
      }),
      subject: asyncValue("subject.getAsync", "Agreement"),
      to: asyncValue("to.getAsync", [
        { displayName: "Client", emailAddress: "client@example.test" },
      ]),
    });
  }
  for (const name of missing) {
    Reflect.deleteProperty(item, name);
  }

  Reflect.set(globalThis, "Office", {
    AsyncResultStatus: { Failed: "failed", Succeeded: "succeeded" },
    context: {
      mailbox: {
        addHandlerAsync: () => undefined,
        item,
        removeHandlerAsync: () => undefined,
        userProfile: { emailAddress: "lawyer@example.test" },
      },
      requirements: {
        isSetSupported: (name: string, version: string) =>
          (name === "Mailbox" && versionAtMost(version, mailbox)) ||
          (name === "DialogOrigin" && dialogOrigin && version === "1.1"),
      },
      ui: {
        displayDialogAsync: record("displayDialogAsync", () => undefined),
      },
    },
    EventType: {
      AttachmentsChanged: "olkAttachmentsChanged",
      DialogEventReceived: "dialogEventReceived",
      DialogMessageReceived: "dialogMessageReceived",
      ItemChanged: "olkItemSelectedChanged",
      RecipientsChanged: "olkRecipientsChanged",
    },
    onReady: async () => await Promise.resolve(),
  });
  return { calls, handlers };
};

afterEach(() => {
  Reflect.deleteProperty(globalThis, "Office");
});

const FILE = { isInline: false, name: "agreement.pdf" } as const;
const INLINE_IMAGE = { isInline: true, name: "logo.png" } as const;

/** Methods above the Mailbox 1.5 floor; none may run on a 1.5 host. */
const ABOVE_FLOOR = [
  "from.getAsync",
  "getAsFileAsync",
  "getAttachmentContentAsync",
  "getAttachmentsAsync",
] as const;

describe("a Mailbox 1.5 host (Exchange Server on-premises)", () => {
  test("reads a received email and its attachment list", async () => {
    const host = installFakeHost({
      attachments: [FILE],
      mailbox: "1.5",
      mode: "read",
    });

    const snapshot = await loadMailSnapshot("item-0");

    expect(snapshot.subject).toBe("Re: Agreement");
    expect(snapshot.bodyText).toBe("Hi");
    expect(snapshot.attachments).toMatchObject({
      items: [{ isInline: false, name: "agreement.pdf" }],
      status: "available",
    });
    expect(await readMessageMime(currentSelection().item)).toBeNull();
    for (const method of ABOVE_FLOOR) {
      expect(host.calls).not.toContain(method);
    }
  });

  test("refuses to file an email with an attached file rather than drop it", async () => {
    installFakeHost({ attachments: [FILE], mailbox: "1.5", mode: "read" });

    const snapshot = await loadMailSnapshot("item-0");

    expect(snapshot.fileSupport).toEqual({
      reason: "requirement-unsupported",
      status: "unavailable",
    });
  });

  test("files an email without attached files by rebuilding it", async () => {
    for (const attachments of [[], [INLINE_IMAGE]]) {
      installFakeHost({ attachments, mailbox: "1.5", mode: "read" });

      const snapshot = await loadMailSnapshot("item-0");

      expect(snapshot.fileSupport).toEqual({
        source: "rebuilt",
        status: "available",
      });
    }
  });

  test("loads a draft whose attachments it cannot list, and never asks for them", async () => {
    const host = installFakeHost({
      attachments: [FILE],
      mailbox: "1.5",
      mode: "compose",
    });

    const snapshot = await loadMailSnapshot("item-0");

    expect(snapshot.mode).toBe("compose");
    expect(snapshot.to).toEqual([
      { email: "client@example.test", name: "Client" },
    ]);
    expect(snapshot.from).toBeNull();
    expect(snapshot.attachments).toEqual({
      reason: "requirement-unsupported",
      status: "unavailable",
    });
    expect(snapshot.fileSupport).toEqual({
      reason: "requirement-unsupported",
      status: "unavailable",
    });
    for (const method of ABOVE_FLOOR) {
      expect(host.calls).not.toContain(method);
    }
  });

  test("listens for no compose-field events", () => {
    const host = installFakeHost({ mailbox: "1.5", mode: "compose" });

    subscribeComposeFieldChanges(() => undefined);

    expect(host.handlers.size).toBe(0);
    expect(host.calls).not.toContain("addHandlerAsync");
  });

  test("opens a reply with the draft", async () => {
    const host = installFakeHost({ mailbox: "1.5", mode: "read" });

    expect(await placeDraft("Thank you.", currentSelection())).toBe(
      "replyForm",
    );
    expect(host.calls).toContain("displayReplyForm");
  });

  test("inserts a draft into the message being written", async () => {
    const host = installFakeHost({ mailbox: "1.5", mode: "compose" });

    expect(await placeDraft("Thank you.", currentSelection())).toBe(
      "composeBody",
    );
    expect(host.calls).toContain("body.prependAsync");
  });
});

describe("a Mailbox 1.7 host", () => {
  test("hears recipient edits but not attachment edits", () => {
    const host = installFakeHost({ mailbox: "1.7", mode: "compose" });

    subscribeComposeFieldChanges(() => undefined);

    expect([...host.handlers.keys()]).toEqual(["olkRecipientsChanged"]);
  });

  test("still cannot list a draft's attachments", async () => {
    installFakeHost({ attachments: [FILE], mailbox: "1.7", mode: "compose" });

    const snapshot = await loadMailSnapshot("item-0");

    expect(snapshot.attachments.status).toBe("unavailable");
    expect(snapshot.fileSupport.status).toBe("unavailable");
  });
});

describe("a Mailbox 1.8 host", () => {
  test("lists a draft's attachments and files it rebuilt", async () => {
    const host = installFakeHost({
      attachments: [FILE],
      mailbox: "1.8",
      mode: "compose",
    });

    const snapshot = await loadMailSnapshot("item-0");

    expect(snapshot.attachments).toMatchObject({
      items: [{ name: "agreement.pdf" }],
      status: "available",
    });
    expect(snapshot.fileSupport).toEqual({
      source: "rebuilt",
      status: "available",
    });
    expect(snapshot.from).toEqual({
      email: "lawyer@example.test",
      name: "Lawyer",
    });
    expect(host.calls).toContain("getAttachmentsAsync");
  });

  test("files a received email with an attached file rebuilt", async () => {
    installFakeHost({ attachments: [FILE], mailbox: "1.8", mode: "read" });

    const snapshot = await loadMailSnapshot("item-0");

    expect(snapshot.fileSupport).toEqual({
      source: "rebuilt",
      status: "available",
    });
    expect(await readMessageMime(currentSelection().item)).toBeNull();
  });

  test("hears recipient and attachment edits", () => {
    const host = installFakeHost({ mailbox: "1.8", mode: "compose" });

    subscribeComposeFieldChanges(() => undefined);

    expect([...host.handlers.keys()].toSorted()).toEqual([
      "olkAttachmentsChanged",
      "olkRecipientsChanged",
    ]);
  });

  test("treats a reported set with a missing method as unavailable", async () => {
    const host = installFakeHost({
      attachments: [FILE],
      mailbox: "1.8",
      missing: ["getAttachmentsAsync", "getAttachmentContentAsync"],
      mode: "compose",
    });

    const snapshot = await loadMailSnapshot("item-0");

    expect(snapshot.attachments).toEqual({
      reason: "api-unavailable",
      status: "unavailable",
    });
    expect(snapshot.fileSupport).toEqual({
      reason: "api-unavailable",
      status: "unavailable",
    });
    expect(host.calls).not.toContain("getAttachmentsAsync");
  });
});

describe("a Mailbox 1.14 host", () => {
  test("files a received email as the mailbox stores it", async () => {
    const host = installFakeHost({
      attachments: [FILE],
      mailbox: "1.14",
      mode: "read",
    });

    const snapshot = await loadMailSnapshot("item-0");
    const mime = await readMessageMime(currentSelection().item);

    expect(snapshot.fileSupport).toEqual({
      source: "mailbox",
      status: "available",
    });
    expect(new TextDecoder().decode(mime ?? new Uint8Array())).toBe(
      "Message-ID: <m@example.test>\r\n",
    );
    expect(host.calls).toContain("getAsFileAsync");
  });
});

describe("the sign-in dialog", () => {
  test("is available with DialogOrigin 1.1", () => {
    installFakeHost({ dialogOrigin: true, mailbox: "1.5", mode: "read" });

    expect(getSignInDialogCapability().status).toBe("available");
  });

  test("is refused, before any dialog opens, without DialogOrigin 1.1", async () => {
    const host = installFakeHost({
      dialogOrigin: false,
      mailbox: "1.14",
      mode: "read",
    });

    expect(getSignInDialogCapability()).toEqual({
      reason: "requirement-unsupported",
      status: "unavailable",
    });
    const error: unknown = await openOfficeSignInDialog({
      promptBeforeOpen: false,
      startUrl: "https://outlook.example.test/auth/start.html",
    }).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(SignInError);
    expect(error).toMatchObject({ failure: "unsupported" });
    expect(host.calls).not.toContain("displayDialogAsync");
  });

  test("reports a pane outside Outlook as such", async () => {
    expect(getSignInDialogCapability()).toEqual({
      reason: "outside-office",
      status: "unavailable",
    });
    const error: unknown = await openOfficeSignInDialog({
      promptBeforeOpen: false,
      startUrl: "https://outlook.example.test/auth/start.html",
    }).catch((error_: unknown) => error_);
    expect(error).toMatchObject({ failure: "outside-office" });
  });
});
