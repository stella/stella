import { createRef } from "react";
import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { InferOk } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { aiUnavailableResponse } from "@/__fixtures__/ai-availability";
import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type { requestAnswerEdit } from "@/features/chat/answer-edit/answer-edit-api";

import { createWebTestEnvironment } from "../../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/chat/thread" });
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { QueryClientProvider } = await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { ChatSelectionToolbar } = await import("./chat-selection-toolbar");
const { ChatProse } = await import("./chat-prose");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { createAppQueryClient } = await import("@/lib/react-query");
const { roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");

const SELECTED_TEXT = "old text";
/** Chrome a message carries beside its prose, such as a tool card's title. */
const CHROME_TEXT = "Using your browser";

const originalRects = Object.getOwnPropertyDescriptor(
  Range.prototype,
  "getClientRects",
);
Object.defineProperty(Range.prototype, "getClientRects", {
  configurable: true,
  value: () => {
    const rect = new DOMRect(20, 40, 80, 20);
    return {
      0: rect,
      length: 1,
      item: () => rect,
      [Symbol.iterator]: () => [rect][Symbol.iterator](),
    };
  },
});

afterEach(async () => {
  document.getSelection()?.removeAllRanges();
  await act(async () => cleanup());
  mock.restore();
});
afterAll(async () => {
  if (originalRects) {
    Object.defineProperty(Range.prototype, "getClientRects", originalRects);
  }
  await unregisterDomEnvironment();
});

/** Rendered answer text with the source offsets the Markdown renderer stamps. */
type AnswerLeaf = {
  text: string;
  start: number;
  end: number;
  offsets: number[];
};
type Answer = { source: string; leaves: [AnswerLeaf, ...AnswerLeaf[]] };

const PLAIN_ANSWER: Answer = {
  source: SELECTED_TEXT,
  leaves: [
    {
      text: SELECTED_TEXT,
      start: 0,
      end: SELECTED_TEXT.length,
      offsets: Array.from(
        { length: SELECTED_TEXT.length + 1 },
        (_, index) => index,
      ),
    },
  ],
};

const member = {
  activeOrganizationId: "organization",
  email: "member@example.test",
  id: "member",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

/** A signed-in member as the server's availability answer finds them. */
const LiveMember = ({ children }: { children: ReactNode }) => (
  <AuthenticatedUserProvider user={member}>
    {children}
  </AuthenticatedUserProvider>
);

const mountSelection = async ({
  availability,
  ai = true,
  isGenerating = false,
  awaitingUser = false,
  answerRewriteAvailability = "available",
  selectedText,
  answer = PLAIN_ANSWER,
}: {
  /** Read what the member can do from this answer instead of `ai`. */
  availability?: ReturnType<typeof aiUnavailableResponse>;
  selectedText?: typeof CHROME_TEXT;
  answer?: Answer;
  ai?: boolean;
  isGenerating?: boolean;
  awaitingUser?: boolean;
  answerRewriteAvailability?: "available" | "anonymized";
} = {}) => {
  document.documentElement.style.overflow = "visible";
  document.body.style.overflow = "visible";
  const rootRef = createRef<HTMLDivElement>();
  const capabilities = resolveActionCapabilities({
    role: "member",
    ai,
    deepl: false,
    ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
    desktop: "none",
    settings: undefined,
  });
  const client = createAppQueryClient();
  if (availability !== undefined) {
    client.setQueryData(roleOptions.queryKey, "member");
    client.setQueryData(
      aiAvailabilityOptions({
        organizationId: member.activeOrganizationId,
        userId: member.id,
      }).queryKey,
      availability,
    );
  }
  const Capabilities = ({ children }: { children: ReactNode }) =>
    availability === undefined ? (
      <ActionCapabilitiesProvider value={capabilities}>
        {children}
      </ActionCapabilitiesProvider>
    ) : (
      <LiveMember>{children}</LiveMember>
    );
  const view = render(
    <ChatThreadTestRouter>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <Capabilities>
              <ChatEditorProvider>
                <div ref={rootRef} style={{ overflow: "visible" }}>
                  <div data-chat-message-id="message-1">
                    <ChatProse>
                      <div data-text-part-index="0">
                        {answer.leaves.map((leaf) => (
                          <span
                            key={leaf.start}
                            data-src-start={leaf.start}
                            data-src-end={leaf.end}
                            data-src-offsets={leaf.offsets.join(",")}
                          >
                            {leaf.text}
                          </span>
                        ))}
                      </div>
                    </ChatProse>
                    <div>
                      <span>{CHROME_TEXT}</span>
                    </div>
                  </div>
                </div>
                <ChatSelectionToolbar
                  rootRef={rootRef}
                  source={{
                    threadRef: {
                      scope: "global",
                      threadId: toChatThreadId(
                        "00000000-0000-4000-8000-000000000001",
                      ),
                    },
                    contextMatterIds: [],
                  }}
                  messages={[
                    {
                      id: "message-1",
                      role: "assistant",
                      revision: 2,
                      parts: [
                        { type: "text", content: answer.source },
                        ...(awaitingUser
                          ? [
                              {
                                type: "tool-call",
                                name: "ask-user",
                                id: "ask-1",
                                state: "input-complete",
                                arguments: "{}",
                              } as const,
                            ]
                          : []),
                      ],
                    },
                  ]}
                  isGenerating={isGenerating}
                  answerRewriteAvailability={answerRewriteAvailability}
                  onAnswerEdited={async () => undefined}
                />
              </ChatEditorProvider>
            </Capabilities>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </ChatThreadTestRouter>,
  );
  view.container.style.overflow = "visible";
  const root = rootRef.current;
  const leaf = view.getByText(selectedText ?? answer.leaves[0].text);
  const lastLeaf =
    selectedText === undefined
      ? view.getByText(answer.leaves.at(-1)?.text ?? "")
      : leaf;
  const text = leaf.firstChild;
  const lastText = lastLeaf.firstChild;
  if (root === null || text === null || lastText === null) {
    throw new TypeError("Selection fixture is missing");
  }
  for (
    let ancestor: HTMLElement | null = root;
    ancestor !== null;
    ancestor = ancestor.parentElement
  ) {
    ancestor.style.overflowX = "visible";
    ancestor.style.overflowY = "visible";
  }
  root.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(lastText, lastText.textContent?.length ?? 0);
  document.getSelection()?.addRange(range);
  await act(async () =>
    fireEvent.pointerUp(leaf, { clientX: 60, clientY: 50 }),
  );
  return view;
};

test("a mapped answer selection opens anchored instructions and Escape closes them", async () => {
  const view = await mountSelection();
  fireEvent.click(view.getByRole("button", { name: "Request edits" }));
  expect(view.getByRole("textbox").getAttribute("aria-invalid")).toBe("false");
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Escape" });
  expect(view.queryByRole("textbox")).toBeNull();
});

test("words selected in a message's chrome offer no selection actions", async () => {
  const view = await mountSelection({ selectedText: CHROME_TEXT });
  expect(
    view.queryByRole("toolbar", { name: messages.chat.selection.toolbarLabel }),
  ).toBeNull();
  expect(view.queryByRole("button", { name: "Copy" })).toBeNull();
});

test("words selected in a message's prose offer the selection actions", async () => {
  const view = await mountSelection();
  expect(view.getByRole("button", { name: "Copy" })).toBeTruthy();
});

test("a member without AI receives no AI selection actions", async () => {
  const view = await mountSelection({ ai: false });
  expect(view.queryByRole("button", { name: "Request edits" })).toBeNull();
  expect(view.getByRole("button", { name: "Copy" })).toBeTruthy();
});

test("a rewrite reaches the server on a member's own computer without a cloud model", async () => {
  const requests: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push(`${request.method} ${new URL(request.url).pathname}`);
        return Response.json({
          content: {
            version: 3,
            data: [{ type: "text", content: "new text" }],
          },
          replacement: "new text",
          edit: {
            type: "ai_span",
            start: 0,
            end: SELECTED_TEXT.length,
            instruction: "Say it shorter",
            model: "fixture-model",
            keySource: "member_computer",
          },
          ranOn: { target: "desktop", harness: "claude-code" },
        } satisfies InferOk<Awaited<ReturnType<typeof requestAnswerEdit>>>);
      },
      { preconnect: () => undefined },
    ),
  );
  const view = await mountSelection({
    availability: aiUnavailableResponse({
      computer: { status: "ready" },
      providerConfiguration: "permission_required",
    }),
  });
  fireEvent.click(view.getByRole("button", { name: "Request edits" }));
  const instruction = view.getByRole("textbox");
  fireEvent.change(instruction, { target: { value: "Say it shorter" } });
  fireEvent.keyDown(instruction, { key: "Enter" });
  await waitFor(() =>
    expect(
      requests.filter((request) => request.endsWith("/span-edit")),
    ).toHaveLength(1),
  );
  const preview = await view.findByRole("dialog");
  await waitFor(() =>
    expect(preview.querySelector("ins")?.textContent).toBe("new"),
  );
});

test("a member whose AI nothing can run receives no AI selection actions", async () => {
  const view = await mountSelection({
    availability: aiUnavailableResponse({
      providerConfiguration: "permission_required",
    }),
  });
  expect(view.queryByRole("button", { name: "Request edits" })).toBeNull();
  expect(view.getByRole("button", { name: "Copy" })).toBeTruthy();
});

test("copying a selection confirms in place", async () => {
  const write = spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const view = await mountSelection();

  fireEvent.click(view.getByRole("button", { name: messages.common.copy }));

  await waitFor(() =>
    expect(
      view.getByRole("button", { name: messages.common.copied }),
    ).toBeDefined(),
  );
  expect(write).toHaveBeenCalledWith(SELECTED_TEXT);
});

const nativeCopy = async () => {
  await act(async () => {
    document.dispatchEvent(new Event("copy", { bubbles: true }));
  });
};

test("the reader's own copy of words selected in a sent message confirms Copy", async () => {
  const view = await mountSelection();

  await nativeCopy();

  expect(
    view.getByRole("button", { name: messages.common.copied }),
  ).toBeDefined();
});

test("a native copy of words outside the transcript leaves Copy unconfirmed", async () => {
  const view = await mountSelection();
  const outside = document.createElement("p");
  outside.textContent = "Composer draft";
  document.body.append(outside);
  const range = document.createRange();
  range.selectNodeContents(outside);
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);

  await nativeCopy();
  outside.remove();
  expect(
    view.queryByRole("button", { name: messages.common.copied }),
  ).toBeNull();

  // Back on the message's words, the bar carries no confirmation over.
  const leaf = view.getByText(SELECTED_TEXT);
  if (leaf.firstChild === null) {
    throw new TypeError("Selection fixture is missing");
  }
  range.setStart(leaf.firstChild, 0);
  range.setEnd(leaf.firstChild, SELECTED_TEXT.length);
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
  await act(async () =>
    fireEvent.pointerUp(leaf, { clientX: 60, clientY: 50 }),
  );

  expect(
    await view.findByRole("button", { name: messages.common.copy }),
  ).toBeDefined();
  expect(
    view.queryByRole("button", { name: messages.common.copied }),
  ).toBeNull();
});

test("a new selection clears a native copy's confirmation", async () => {
  const view = await mountSelection();
  await nativeCopy();
  expect(
    view.getByRole("button", { name: messages.common.copied }),
  ).toBeDefined();

  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
  });

  expect(
    view.getByRole("button", { name: messages.common.copy }),
  ).toBeDefined();
  expect(
    view.queryByRole("button", { name: messages.common.copied }),
  ).toBeNull();
});

test("a Copy that settles after the selection changed does not confirm", async () => {
  const pending = Promise.withResolvers<undefined>();
  spyOn(navigator.clipboard, "writeText").mockReturnValue(pending.promise);
  const view = await mountSelection();

  fireEvent.click(view.getByRole("button", { name: messages.common.copy }));
  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
  });
  await act(async () => {
    pending.resolve(undefined);
    await pending.promise;
  });

  expect(
    view.queryByRole("button", { name: messages.common.copied }),
  ).toBeNull();
});

test("streaming prevents opening an edit from the selection toolbar", async () => {
  const view = await mountSelection({ isGenerating: true });
  const action = view.getByRole("button", { name: "Request edits" });
  expect(action.getAttribute("aria-disabled")).toBe("true");
  expect(
    (
      await view.findByRole("button", {
        name: messages.chat.answerEdit.formatKind,
      })
    ).getAttribute("aria-disabled"),
  ).toBe("true");
  expect(
    isDisabledControl(
      view.getByRole("button", { name: messages.chat.selection.askInNewChat }),
    ),
  ).toBe(false);
  fireEvent.click(action);
  fireEvent.click(
    await view.findByRole("button", {
      name: messages.chat.answerEdit.formatKind,
    }),
  );
  expect(view.queryByRole("button", { name: "Bold" })).toBeNull();
  expect(view.queryByRole("textbox")).toBeNull();
  expect(view.queryByRole("dialog")).toBeNull();
});

test("an anonymized conversation exposes no answer rewrite", async () => {
  const view = await mountSelection({
    answerRewriteAvailability: "anonymized",
  });
  expect(view.queryByRole("button", { name: "Request edits" })).toBeNull();
  expect(view.getByRole("button", { name: "Copy" })).toBeTruthy();
});

test("an unresolved user-input turn disables editing while new-chat selection remains available", async () => {
  const view = await mountSelection({ awaitingUser: true });
  const edit = view.getByRole("button", { name: messages.chat.answerEdit.ask });
  expect(edit.getAttribute("aria-disabled")).toBe("true");
  expect(
    (
      await view.findByRole("button", {
        name: messages.chat.answerEdit.formatKind,
      })
    ).getAttribute("aria-disabled"),
  ).toBe("true");
  expect(
    isDisabledControl(
      view.getByRole("button", { name: messages.chat.selection.askInNewChat }),
    ),
  ).toBe(false);
  fireEvent.click(edit);
  fireEvent.click(
    await view.findByRole("button", {
      name: messages.chat.answerEdit.formatKind,
    }),
  );
  expect(view.queryByRole("button", { name: "Bold" })).toBeNull();
  expect(view.queryByRole("textbox")).toBeNull();
  expect(view.queryByRole("dialog")).toBeNull();
});

test("formatting remains available to members without AI and opens a link instruction form", async () => {
  const view = await mountSelection({ ai: false });
  expect(view.queryByRole("button", { name: "Request edits" })).toBeNull();
  // Formatting folds behind one button so the bar leads with ask, quote, copy.
  expect(view.queryByRole("button", { name: "Bold" })).toBeNull();
  fireEvent.click(
    await view.findByRole("button", {
      name: messages.chat.answerEdit.formatKind,
    }),
  );
  expect(
    isDisabledControl(await view.findByRole("button", { name: "Bold" })),
  ).toBe(false);
  fireEvent.click(view.getByRole("button", { name: "Link address" }));
  expect(await view.findByRole("textbox")).toBeTruthy();
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Escape" });
  expect(view.queryByRole("textbox")).toBeNull();
});

const codeLeaf = (text: string, start: number): AnswerLeaf => ({
  text,
  start,
  end: start + text.length + 2,
  offsets: Array.from(
    { length: text.length + 1 },
    (_, index) => start + 1 + index,
  ),
});

test("formats the selection cannot take are disabled with the reason", async () => {
  const view = await mountSelection({
    answer: { source: "`old text`", leaves: [codeLeaf("old text", 0)] },
  });
  fireEvent.click(
    await view.findByRole("button", {
      name: messages.chat.answerEdit.formatKind,
    }),
  );
  for (const name of [messages.folio.bold, messages.folio.italic]) {
    const control = await view.findByRole("button", { name });
    expect(control.getAttribute("aria-disabled")).toBe("true");
    const describedBy = control.getAttribute("aria-describedby") ?? "";
    expect(document.querySelector(`[id="${describedBy}"]`)?.textContent).toBe(
      messages.chat.answerEdit.formatNoText,
    );
    fireEvent.click(control);
  }
  expect(view.queryByRole("alert")).toBeNull();
  expect(
    isDisabledControl(
      view.getByRole("button", { name: messages.chat.answerEdit.linkAddress }),
    ),
  ).toBe(false);
});

test("a selection no format applies to offers no Formatting button", async () => {
  const formatLogic =
    await import("@/features/chat/answer-edit/markdown-format.logic");
  const availability = spyOn(formatLogic, "answerFormatAvailability");
  const source = "| `old` | `text` |\n| --- | --- |";
  const view = await mountSelection({
    answer: {
      source,
      leaves: [
        codeLeaf("old", source.indexOf("`old`")),
        codeLeaf("text", source.indexOf("`text`")),
      ],
    },
  });
  expect(view.getByRole("button", { name: messages.common.copy })).toBeTruthy();
  // The offer is worked out once the formatting rules load.
  await waitFor(() => expect(availability).toHaveBeenCalled());
  expect(
    view.queryByRole("button", { name: messages.chat.answerEdit.formatKind }),
  ).toBeNull();
});
