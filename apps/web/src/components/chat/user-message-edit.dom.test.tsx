import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { CHAT_MESSAGE_EDIT_ERROR_CODE } from "@stll/api-contract";
import type {
  ChatLocalFilesUndoAnswer,
  ChatLocalFilesUndoRead,
} from "@stll/api-contract/chat-local-files-undo";
import { createChatPastedTextPart } from "@stll/api-contract/chat-pasted-text";
import { USER_FILE_URL_PREFIX } from "@stll/api-contract/user-file-url";
import { htmlToMarkdown } from "@stll/chat/html-to-markdown";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { PASTED_TEXT_CHIP_MAX_LINES } from "@/components/chat-pasted-text";
import type {
  UserMessageEdit,
  UserMessageEditOutcome,
} from "@/components/chat/user-message-edit.logic";
import { createUuid } from "@/lib/uuid";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { Editor } = await import("@tiptap/core");
const { Selection } = await import("@tiptap/pm/state");

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { stellaToast } = await import("@stll/ui/toast");
const { EditableUserMessage } = await import("./user-message-edit");
const { createUserMessageEditSessions } =
  await import("@/components/chat/user-message-edit.logic");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { hasUnsavedWork } = await import("@/hooks/unsaved-work-registry");
const en = (await import("@/i18n/langs/en.json")).default;

const THREAD_ID = "018f0000-0000-7000-8000-0000000000a1";
const MESSAGE_ID = "018f0000-0000-7000-8000-0000000000a2";
const UNDO_PATH = `/v1/chat/threads/${THREAD_ID}/messages/${MESSAGE_ID}/local-files/undo`;

/** The undo endpoint as a test sets it, and what reached it, in order. */
const server: {
  read: ChatLocalFilesUndoRead;
  /** Optional response for `GET ...?diff=true`; falls back to `read`. */
  diffRead: ChatLocalFilesUndoRead | null;
  answer: { status: number; body: ChatLocalFilesUndoAnswer };
  /** Every call the page made: `diff` for a diff check, `undo` for a request, `send` for an edit. */
  calls: ("diff" | "undo" | "send")[];
  reads: number;
  /** When set, the undo request answers only once it settles. */
  undoHeld: Promise<undefined> | null;
  /** Storage link requests: the path asked for and the credentials sent. */
  linkRequests: { path: string; credentials: RequestCredentials | undefined }[];
} = {
  read: {
    files: { type: "none" },
    conversation: { type: "continues" },
    undo: null,
  },
  diffRead: null,
  answer: {
    status: 202,
    body: {
      status: "accepted",
      undo: {
        restoreId: "018f0000-0000-7000-8000-0000000000c1",
        state: "restored",
        reason: null,
      },
      reason: null,
    },
  },
  calls: [],
  reads: 0,
  undoHeld: null,
  linkRequests: [],
};

/** Where the test's storage serves a file asked for by its API path. */
const storageUrlOf = (path: string) =>
  `https://documents.example.test${path}.webp?X-Amz-Expires=900`;

/** The undo request's answer when a test sets none: done at once. */
const RESTORED_ANSWER = server.answer;

const clients: InstanceType<typeof QueryClient>[] = [];
beforeEach(() => {
  server.read = {
    files: { type: "none" },
    conversation: { type: "continues" },
    undo: null,
  };
  server.diffRead = null;
  server.answer = RESTORED_ANSWER;
  server.calls = [];
  server.reads = 0;
  server.undoHeld = null;
  server.linkRequests = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : input.toString(),
        );
        const method = (
          init?.method ?? (input instanceof Request ? input.method : "GET")
        ).toUpperCase();
        if (
          url.pathname.startsWith("/v1/user-files/") &&
          url.searchParams.get("delivery") === "link"
        ) {
          server.linkRequests.push({
            path: url.pathname,
            credentials:
              init?.credentials ??
              (input instanceof Request ? input.credentials : undefined),
          });
          return Response.json({
            url: storageUrlOf(url.pathname),
            expiresAt: "2099-01-01T00:00:00.000Z",
          });
        }
        if (url.pathname !== UNDO_PATH) {
          return Response.json({});
        }
        if (method === "POST") {
          server.calls.push("undo");
          await server.undoHeld;
          return Response.json(server.answer.body, {
            status: server.answer.status,
          });
        }
        if (url.searchParams.get("diff") === "true") {
          server.calls.push("diff");
          return Response.json(server.diffRead ?? server.read);
        }
        server.reads += 1;
        return Response.json(server.read);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
});
afterEach(async () => {
  mock.restore();
  await act(async () => {
    cleanup();
    for (const client of clients) {
      client.clear();
    }
    clients.length = 0;
  });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

type EditableUserMessageProps = Parameters<typeof EditableUserMessage>[0];
type UserMessageEditActions = NonNullable<EditableUserMessageProps["actions"]>;

/** The message body the transcript renders when no edit is open. */
const SENT_BODY = "Sent message body";

const NDA_FILE_ID = "018f0000-0000-7000-8000-0000000000f1";

const ndaDocument = {
  metadata: { filename: "nda.pdf" },
  source: {
    mimeType: "application/pdf",
    type: "url" as const,
    value: "/v1/user-files/018f0000-0000-7000-8000-0000000000f1",
  },
  type: "document" as const,
};

const message: EditableUserMessageProps["message"] = {
  id: MESSAGE_ID,
  parts: [{ type: "text", content: "Review the **draft** NDA" }, ndaDocument],
  role: "user",
};

/** Actions that record what the message asked for; the server accepts
 *  every edit. */
const createActions = () => {
  const started: true[] = [];
  /** Each sent edit: the message it replaces and what it carries. */
  const submitted: [string, UserMessageEdit][] = [];
  /** The edit sessions whose form holds the queue now. */
  const holding: string[] = [];
  const sessions = createUserMessageEditSessions(createUuid);
  const actions: UserMessageEditActions = {
    threadId: THREAD_ID,
    openSession: (messageId) => sessions.open(messageId),
    holdQueue: (sessionId) => {
      holding.push(sessionId);
      return () => {
        holding.splice(holding.indexOf(sessionId), 1);
      };
    },
    onStart: () => {
      started.push(true);
    },
    onSubmit: async (messageId, edit) => {
      submitted.push([messageId, edit]);
      server.calls.push("send");
      await Promise.resolve();
      return { type: "accepted" };
    },
  };
  return { actions, holding, started, submitted };
};

const renderMessage = ({
  actions,
  authorName,
  isGenerating = false,
  target = message,
}: {
  actions: UserMessageEditActions | undefined;
  authorName?: string;
  isGenerating?: boolean;
  target?: EditableUserMessageProps["message"];
}) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <ChatThreadTestRouter>
        <IntlProvider locale="en" messages={en} timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "018f0000-0000-7000-8000-0000000000b1",
              email: "member@example.test",
              id: "018f0000-0000-7000-8000-0000000000b2",
              image: null,
              name: "Member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <TooltipProvider>
              <EditableUserMessage
                actions={actions}
                authorName={authorName}
                isGenerating={isGenerating}
                message={target}
              >
                <p>{SENT_BODY}</p>
              </EditableUserMessage>
            </TooltipProvider>
          </AuthenticatedUserProvider>
        </IntlProvider>
      </ChatThreadTestRouter>
    </QueryClientProvider>,
  );
};

const REMOVE_NDA = en.chat.editMessageRemoveAttachment.replace(
  "{name}",
  "nda.pdf",
);

const openEditor = (view: ReturnType<typeof renderMessage>) => {
  fireEvent.click(view.getByRole("button", { name: en.chat.editMessage }));
  return view.getByRole("textbox", { name: en.chat.editMessageInput });
};

const editorOf = (field: HTMLElement) =>
  "editor" in field && field.editor instanceof Editor
    ? field.editor
    : panic("The edit field has no editor");

describe("editing a sent message", () => {
  test("opens on the message's content and attachments, stopping a running turn first", () => {
    const { actions, started } = createActions();
    const view = renderMessage({ actions });

    const field = openEditor(view);

    expect(started).toHaveLength(1);
    expect(field.textContent).toBe("Review the draft NDA");
    // Bold text opens bold, as the composer holds it.
    expect(field.querySelector("strong")?.textContent).toBe("draft");
    expect(view.queryByText(SENT_BODY)).toBeNull();
    expect(view.getByRole("button", { name: REMOVE_NDA })).toBeDefined();
    expect(view.getByText(en.chat.editMessageNotice)).toBeDefined();
  });

  test("is ready at the end of its text at once, and then leaves the caret to the user", async () => {
    const { actions } = createActions();
    const view = renderMessage({ actions });

    const field = openEditor(view);

    expect(document.activeElement).toBe(field);
    const editor = editorOf(field);
    const end = Selection.atEnd(editor.state.doc);
    expect(editor.state.selection.eq(end)).toBe(true);

    // What a user does as soon as the field shows: take all of it, then type.
    const created = Promise.withResolvers<undefined>();
    editor.on("create", () => created.resolve(undefined));
    act(() => {
      editor.commands.selectAll();
    });
    // The editor reports its creation after any focus of its own.
    await act(async () => {
      await created.promise;
    });
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("Review the lease"));
    });
    expect(field.textContent).toBe("Review the lease");
  });

  test("an attachment part of which was not scanned keeps saying so", () => {
    const { actions } = createActions();
    const view = renderMessage({
      actions,
      target: {
        ...message,
        parts: [
          { type: "text", content: "Review the bundle" },
          {
            ...ndaDocument,
            metadata: { filename: "nda.pdf", unscannedContent: ["encrypted"] },
          },
        ],
      },
    });

    openEditor(view);

    expect(
      view.getByRole("button", {
        name: en.workspaces.files.unscannedContent.encrypted,
      }),
    ).toBeDefined();
  });

  // The test API is on another origin than the page, whose image requests
  // carry no cookie: the card shows the storage link the API answers to a
  // credentialed request.
  test("a PDF with a generated first page opens on its card and can be removed", async () => {
    const { actions, submitted } = createActions();
    const view = renderMessage({
      actions,
      target: {
        ...message,
        parts: [
          { type: "text", content: "Review the draft NDA" },
          {
            ...ndaDocument,
            source: {
              ...ndaDocument.source,
              value: `${USER_FILE_URL_PREFIX}${NDA_FILE_ID}`,
            },
            metadata: {
              filename: "nda.pdf",
              placeholder: "data:image/png;base64,AAAA",
            },
          },
        ],
      },
    });

    openEditor(view);

    const thumbnailPath = `/v1/user-files/${NDA_FILE_ID}/thumbnail`;
    const page = await view.findByAltText("nda.pdf");
    expect(page.getAttribute("src")).toBe(storageUrlOf(thumbnailPath));
    expect(server.linkRequests).toEqual([
      { path: thumbnailPath, credentials: "include" },
    ]);
    expect(
      view
        .getByRole("link", { name: "nda.pdf" })
        .getAttribute("href")
        ?.endsWith(`/user-files/${NDA_FILE_ID}/content`),
    ).toBe(true);
    expect(view.getByText("PDF")).toBeDefined();

    fireEvent.click(view.getByRole("button", { name: REMOVE_NDA }));
    expect(view.queryByAltText("nda.pdf")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));
    expect(submitted.at(0)?.[1].attachments).toEqual([]);
  });

  test("cancel puts the message back as it was", () => {
    const { actions, submitted } = createActions();
    const view = renderMessage({ actions });

    openEditor(view);
    fireEvent.click(view.getByRole("button", { name: REMOVE_NDA }));
    fireEvent.click(view.getByRole("button", { name: en.common.cancel }));

    expect(view.getByText(SENT_BODY)).toBeDefined();
    expect(submitted).toEqual([]);
    // The next edit starts from the message again, attachment included.
    openEditor(view);
    expect(view.getByRole("button", { name: REMOVE_NDA })).toBeDefined();
  });

  test("escape cancels the edit", () => {
    const { actions, submitted } = createActions();
    const view = renderMessage({ actions });

    fireEvent.keyDown(openEditor(view), { key: "Escape" });

    expect(view.getByText(SENT_BODY)).toBeDefined();
    expect(submitted).toEqual([]);
  });

  test("send writes the composer's markup and the kept attachments", async () => {
    const { actions, holding, submitted } = createActions();
    const view = renderMessage({ actions });

    openEditor(view);
    expect(holding).toHaveLength(1);
    fireEvent.click(view.getByRole("button", { name: REMOVE_NDA }));
    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));

    expect(submitted).toEqual([
      [
        MESSAGE_ID,
        {
          attachments: [],
          html: "<p>Review the <strong>draft</strong> NDA</p>",
        },
      ],
    ]);
    // Once the server accepted it, the form closes and releases the queue;
    // the sent copy takes the message's place.
    await waitFor(() => {
      expect(
        view.queryByRole("textbox", { name: en.chat.editMessageInput }) ===
          null,
      ).toBe(true);
    });
    // The closed form's effects run once React flushes them.
    await act(async () => {
      await Promise.resolve();
    });
    expect(holding).toEqual([]);
  });

  describe("while a sent edit waits for the server", () => {
    /** Sends the edit through actions the test answers itself, and checks
     *  that the draft cannot change while the answer is out. */
    const sendAndWait = async (outcome: UserMessageEditOutcome) => {
      const { actions, submitted } = createActions();
      const answered = Promise.withResolvers<undefined>();
      const view = renderMessage({
        actions: {
          ...actions,
          onSubmit: async (...call) => {
            await actions.onSubmit(...call);
            await answered.promise;
            return outcome;
          },
        },
      });
      const field = openEditor(view);
      fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));

      await waitFor(() => {
        expect(field.getAttribute("contenteditable")).toBe("false");
      });
      fireEvent.paste(field, { clipboardData: plainTextClipboard(" more") });
      fireEvent.keyDown(field, { key: "Enter" });
      expect(field.textContent).toBe("Review the draft NDA");
      expect(view.queryByRole("button", { name: REMOVE_NDA }) === null).toBe(
        true,
      );
      const send = view.getByRole("button", { name: en.chat.sendPrompt });
      expect(
        send.hasAttribute("disabled") ||
          send.getAttribute("aria-disabled") === "true",
      ).toBe(true);
      expect(submitted).toHaveLength(1);

      await act(async () => {
        answered.resolve(undefined);
        await answered.promise;
      });
      return { field, submitted, view };
    };

    test("an accepted answer closes the form on the draft that was sent", async () => {
      const { submitted, view } = await sendAndWait({ type: "accepted" });

      await waitFor(() => {
        expect(
          view.queryByRole("textbox", { name: en.chat.editMessageInput }) ===
            null,
        ).toBe(true);
      });
      expect(submitted.map(([, edit]) => edit)).toEqual([
        {
          attachments: [ndaDocument],
          html: "<p>Review the <strong>draft</strong> NDA</p>",
        },
      ]);
    });

    test("a shared chat's refusal reads in the error map's words", async () => {
      const { view } = await sendAndWait({
        type: "shared-chat-refused",
        message: en.errors.apiCodes.chatShareRewriteWhileQueued,
      });

      await view.findByText(en.errors.apiCodes.chatShareRewriteWhileQueued);
    });

    test("a refusal hands the draft back, editable and intact", async () => {
      const { field, view } = await sendAndWait({
        code: CHAT_MESSAGE_EDIT_ERROR_CODE.turnRunning,
        type: "edit-refused",
      });

      await waitFor(() => {
        expect(field.getAttribute("contenteditable")).toBe("true");
      });
      expect(field.textContent).toBe("Review the draft NDA");
      expect(view.getByRole("button", { name: REMOVE_NDA })).toBeDefined();
      fireEvent.paste(field, { clipboardData: plainTextClipboard(" again") });
      expect(field.textContent).toBe("Review the draft NDA again");
    });
  });

  test("a refused edit keeps the form open on the draft and says why", async () => {
    const { actions, submitted } = createActions();
    const refusing: UserMessageEditActions = {
      ...actions,
      onSubmit: async (...call) => {
        await actions.onSubmit(...call);
        return {
          type: "edit-refused",
          code: CHAT_MESSAGE_EDIT_ERROR_CODE.historyChanged,
        };
      },
    };
    const view = renderMessage({ actions: refusing });

    fireEvent.paste(openEditor(view), {
      clipboardData: plainTextClipboard(" today"),
    });
    fireEvent.click(view.getByRole("button", { name: REMOVE_NDA }));
    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));

    expect((await view.findByRole("alert")).textContent).toBe(
      en.chat.editMessageRefusedHistoryChanged,
    );
    const field = view.getByRole("textbox", { name: en.chat.editMessageInput });
    expect(field.textContent).toBe("Review the draft NDA today");
    expect(view.queryByRole("button", { name: REMOVE_NDA })).toBeNull();
    // The same draft can be sent again.
    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));
    expect(submitted.map(([, edit]) => edit)).toEqual([
      {
        attachments: [],
        html: "<p>Review the <strong>draft</strong> NDA today</p>",
      },
      {
        attachments: [],
        html: "<p>Review the <strong>draft</strong> NDA today</p>",
      },
    ]);
  });

  test("an open form holds the queue until it closes", () => {
    const { actions, holding } = createActions();
    const view = renderMessage({ actions });

    openEditor(view);
    expect(holding).toHaveLength(1);
    fireEvent.click(view.getByRole("button", { name: en.common.cancel }));
    expect(holding).toEqual([]);
  });

  test("a changed edit is unsaved work until the form closes", async () => {
    const { actions } = createActions();
    const view = renderMessage({ actions });

    const field = openEditor(view);
    expect(hasUnsavedWork()).toBe(false);
    fireEvent.paste(field, {
      clipboardData: plainTextClipboard(" today"),
    });
    await waitFor(() => {
      expect(hasUnsavedWork()).toBe(true);
    });
    fireEvent.click(view.getByRole("button", { name: en.common.cancel }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(hasUnsavedWork()).toBe(false);
  });

  test("enter sends", () => {
    const { actions, submitted } = createActions();
    const view = renderMessage({ actions });

    fireEvent.keyDown(openEditor(view), { key: "Enter" });

    expect(submitted.at(0)?.[1]).toEqual({
      attachments: [ndaDocument],
      html: "<p>Review the <strong>draft</strong> NDA</p>",
    });
  });

  test("an edit whose text looks like a credential is held, as a new message is", () => {
    const warning = spyOn(stellaToast, "warning").mockReturnValue("held");
    const { actions, submitted } = createActions();
    const view = renderMessage({
      actions,
      target: {
        id: MESSAGE_ID,
        parts: [{ type: "text", content: `Use sk-${"a".repeat(32)}` }],
        role: "user",
      },
    });

    fireEvent.keyDown(openEditor(view), { key: "Enter" });

    expect(submitted).toEqual([]);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith(
      en.chat.credentialSendTitle,
      expect.anything(),
    );
    expect(
      view.getByRole("textbox", { name: en.chat.editMessageInput }),
    ).toBeDefined();
  });

  test("a numbered list the user typed comes back with its numbers", () => {
    const { actions, submitted } = createActions();
    const view = renderMessage({
      actions,
      target: {
        id: MESSAGE_ID,
        parts: [{ type: "text", content: "1. Parties  \n2. Term" }],
        role: "user",
      },
    });

    expect(openEditor(view).textContent).toBe("1. Parties2. Term");
    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));
    expect(submitted.at(0)?.[1].html).toBe("<p>1. Parties<br>2. Term</p>");
  });

  test("a just-sent message opens from the composer markup it holds", () => {
    const { actions, submitted } = createActions();
    const view = renderMessage({
      actions,
      target: {
        id: MESSAGE_ID,
        parts: [{ type: "text", content: "<p>Just <strong>sent</strong></p>" }],
        role: "user",
      },
    });

    openEditor(view);
    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));
    expect(submitted.at(0)?.[1].html).toBe("<p>Just <strong>sent</strong></p>");
  });

  test("waits for a running turn to stop", () => {
    const { actions, submitted } = createActions();
    const view = renderMessage({ actions, isGenerating: true });

    openEditor(view);
    const send = view.getByRole("button", { name: en.chat.sendPrompt });
    expect(
      send.hasAttribute("disabled") ||
        send.getAttribute("aria-disabled") === "true",
    ).toBe(true);
    fireEvent.click(send);
    expect(submitted).toEqual([]);
  });

  test("offers no edit without actions or on another role", () => {
    const withoutActions = renderMessage({ actions: undefined });
    expect(
      withoutActions.queryByRole("button", { name: en.chat.editMessage }),
    ).toBeNull();
    cleanup();

    const assistant = renderMessage({
      actions: createActions().actions,
      target: { ...message, role: "assistant" },
    });
    expect(
      assistant.queryByRole("button", { name: en.chat.editMessage }),
    ).toBeNull();
    expect(assistant.getByText(SENT_BODY)).toBeDefined();
  });
});

/** A clipboard holding plain text, as a browser hands it to a paste. */
const plainTextClipboard = (text: string) => ({
  getData: (type: string) => (type === "text/plain" ? text : ""),
  items: [],
  types: ["text/plain"],
});

describe("editing someone else's message in a shared chat", () => {
  test("the edit says whose message it changes, before and while editing", () => {
    const view = renderMessage({
      actions: createActions().actions,
      authorName: "Klára Dvořáková",
    });
    const name = "Klára Dvořáková";
    fireEvent.click(
      view.getByRole("button", {
        name: en.chat.share.editOthersMessage.replace("{name}", () => name),
      }),
    );
    expect(
      view.getByText(
        en.chat.share.editOthersMessageNotice.replaceAll("{name}", () => name),
      ),
    ).toBeDefined();
    expect(view.queryByText(en.chat.editMessageNotice)).toBeNull();
  });
});

describe("pasting into the edit form", () => {
  // A message with no text, so the paste is all the edit holds.
  const attachmentOnly: EditableUserMessageProps["message"] = {
    id: MESSAGE_ID,
    parts: [ndaDocument],
    role: "user",
  };

  test("pasted lines stay lines through the request and the stored Markdown", () => {
    const { actions, submitted } = createActions();
    const view = renderMessage({ actions, target: attachmentOnly });

    fireEvent.paste(openEditor(view), {
      clipboardData: plainTextClipboard("First\nSecond"),
    });
    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));

    const edit = submitted.at(0)?.[1];
    expect(edit?.html).toBe("<p>First<br>Second</p>");
    // What the server stores for it: the two lines, a line break between.
    expect(htmlToMarkdown(edit?.html ?? "")).toBe("First  \nSecond\n");
  });

  test("a long paste travels as a pasted-text attachment, as from the composer", () => {
    const { actions, submitted } = createActions();
    const view = renderMessage({ actions, target: attachmentOnly });
    const long = Array.from(
      { length: PASTED_TEXT_CHIP_MAX_LINES + 1 },
      (_, line) => `Clause ${String(line + 1)}`,
    ).join("\n");

    fireEvent.paste(openEditor(view), {
      clipboardData: plainTextClipboard(long),
    });
    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));

    expect(submitted.at(0)?.[1]).toEqual({
      attachments: [ndaDocument, createChatPastedTextPart(long)],
      html: "",
    });
  });
});

/** The read of a chat whose turns since the message worked in a folder. */
const localRead = (
  files: ChatLocalFilesUndoRead["files"],
): ChatLocalFilesUndoRead => ({
  files,
  conversation: { type: "continues" },
  undo: null,
});

describe("undoing the file changes made since the message", () => {
  test("never shows a checkbox in the edit state, even when local files are available or unavailable", async () => {
    server.read = localRead({ type: "available" });
    const { actions } = createActions();
    const view = renderMessage({ actions });

    openEditor(view);
    await waitFor(() => {
      expect(server.reads).toBe(1);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(view.queryByRole("checkbox")).toBeNull();
    expect(
      view.queryByText(en.chat.localFilesUndo.conversationRestarts),
    ).toBeNull();
  });

  test("submits immediately without prompting when files are unavailable", async () => {
    server.read = localRead({ type: "unavailable", reason: "several_folders" });
    const { actions } = createActions();
    const view = renderMessage({ actions });

    openEditor(view);
    await waitFor(() => {
      expect(server.reads).toBe(1);
    });
    expect(view.queryByRole("checkbox")).toBeNull();

    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));
    await waitFor(() => {
      expect(server.calls).toEqual(["send"]);
    });
  });

  test("submits immediately without prompting when the count-only diff reports 0 changed files", async () => {
    server.read = localRead({ type: "available" });
    server.diffRead = localRead({ type: "available", changedFileCount: 0 });
    const { actions } = createActions();
    const view = renderMessage({ actions });

    openEditor(view);
    await waitFor(() => {
      expect(server.reads).toBe(1);
    });

    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));
    await waitFor(() => {
      expect(server.calls).toEqual(["diff", "send"]);
    });
  });

  test("prompts inline with changed file count, focuses Send keep files, and supports Back and Keep", async () => {
    server.read = localRead({ type: "available" });
    server.diffRead = localRead({ type: "available", changedFileCount: 3 });
    const { actions } = createActions();
    const view = renderMessage({ actions });

    openEditor(view);
    await waitFor(() => {
      expect(server.reads).toBe(1);
    });

    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));
    await view.findByRole("button", {
      name: en.chat.localFilesUndo.sendKeepFiles,
    });
    expect(
      view.getByText(
        "3 files in the folder changed since this message. Revert them?",
      ),
    ).toBeDefined();
    expect(view.getByText(en.chat.localFilesUndo.optionHint)).toBeDefined();
    expect(document.activeElement?.textContent).toBe(
      en.chat.localFilesUndo.sendKeepFiles,
    );

    // Clicking Back returns to editing without sending.
    fireEvent.click(view.getByRole("button", { name: en.common.back }));
    expect(
      view.getByRole("button", { name: en.chat.sendPrompt }),
    ).toBeDefined();
    expect(server.calls).toEqual(["diff"]);

    // Submitting again and choosing "Send, keep files" submits without reverting.
    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));
    fireEvent.click(
      await view.findByRole("button", {
        name: en.chat.localFilesUndo.sendKeepFiles,
      }),
    );
    await waitFor(() => {
      expect(server.calls).toEqual(["diff", "diff", "send"]);
    });
  });

  test("clicking Send and revert files restores the folder first, then sends the edit", async () => {
    server.read = localRead({ type: "available" });
    server.diffRead = localRead({ type: "available", changedFileCount: 1 });
    const { actions, submitted } = createActions();
    const view = renderMessage({ actions });

    openEditor(view);
    await waitFor(() => {
      expect(server.reads).toBe(1);
    });

    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));
    expect(
      await view.findByText(
        "1 file in the folder changed since this message. Revert it?",
      ),
    ).toBeDefined();
    fireEvent.click(
      view.getByRole("button", { name: en.chat.localFilesUndo.sendAndRevert }),
    );

    await waitFor(() => {
      expect(server.calls).toEqual(["diff", "undo", "send"]);
    });
    expect(submitted.map(([messageId]) => messageId)).toEqual([MESSAGE_ID]);
  });

  test("an edit cancelled while its undo is answered sends nothing once the folder is restored", async () => {
    server.read = localRead({ type: "available" });
    server.diffRead = localRead({ type: "available", changedFileCount: 2 });
    const held = Promise.withResolvers<undefined>();
    server.undoHeld = held.promise;
    const { actions, submitted } = createActions();
    const view = renderMessage({ actions });

    openEditor(view);
    await waitFor(() => {
      expect(server.reads).toBe(1);
    });
    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));
    fireEvent.click(
      await view.findByRole("button", {
        name: en.chat.localFilesUndo.sendAndRevert,
      }),
    );
    await waitFor(() => {
      expect(server.calls).toEqual(["diff", "undo"]);
    });
    fireEvent.click(view.getByRole("button", { name: en.common.cancel }));
    expect(view.getByText(SENT_BODY)).toBeDefined();

    await act(async () => {
      held.resolve(undefined);
      await held.promise;
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(server.calls).toEqual(["diff", "undo"]);
    expect(submitted).toEqual([]);
  });

  test("a refused undo sends nothing, keeps the draft and shows why, allowing Send keep files", async () => {
    server.read = localRead({ type: "available" });
    server.diffRead = localRead({ type: "available", changedFileCount: 2 });
    server.answer = {
      status: 409,
      body: { status: "refused", undo: null, reason: "desktop_offline" },
    };
    const { actions, submitted } = createActions();
    const view = renderMessage({ actions });

    const field = openEditor(view);
    fireEvent.paste(field, { clipboardData: plainTextClipboard(" today") });
    await waitFor(() => {
      expect(server.reads).toBe(1);
    });
    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));
    fireEvent.click(
      await view.findByRole("button", {
        name: en.chat.localFilesUndo.sendAndRevert,
      }),
    );

    expect((await view.findByRole("alert")).textContent).toBe(
      en.chat.localFilesUndo.refused.desktopOffline,
    );
    expect(server.calls).toEqual(["diff", "undo"]);
    expect(submitted).toEqual([]);
    expect(field.textContent).toBe("Review the draft NDA today");

    // Member can still send while keeping files.
    fireEvent.click(
      view.getByRole("button", { name: en.chat.localFilesUndo.sendKeepFiles }),
    );
    await waitFor(() => {
      expect(server.calls).toEqual(["diff", "undo", "send"]);
    });
  });

  test("falls back to asking without a count when the diff count is unavailable", async () => {
    server.read = localRead({ type: "available" });
    server.diffRead = localRead({ type: "available", changedFileCount: null });
    const { actions } = createActions();
    const view = renderMessage({ actions });

    openEditor(view);
    await waitFor(() => {
      expect(server.reads).toBe(1);
    });

    fireEvent.click(view.getByRole("button", { name: en.chat.sendPrompt }));
    await view.findByRole("button", {
      name: en.chat.localFilesUndo.sendKeepFiles,
    });
    expect(view.getByText(en.chat.localFilesUndo.confirmUnknown)).toBeDefined();
    expect(document.activeElement?.textContent).toBe(
      en.chat.localFilesUndo.sendKeepFiles,
    );
  });

  test("says the agent starts over when the reply before the message did not finish", async () => {
    server.read = {
      files: { type: "none" },
      conversation: { type: "restarts", reason: "previous_not_finished" },
      undo: null,
    };
    const { actions } = createActions();
    const view = renderMessage({ actions });

    openEditor(view);

    expect(
      await view.findByText(en.chat.localFilesUndo.conversationRestarts),
    ).toBeDefined();
  });
});
