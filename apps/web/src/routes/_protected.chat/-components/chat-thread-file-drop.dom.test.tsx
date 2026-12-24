import type { Ref } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ChatEditorController } from "@/components/chat-editor-provider";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { createRef, useImperativeHandle } = await import("react");
const { cleanup, createEvent, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { ChatEditorProvider, useChatEditor } =
  await import("@/components/chat-editor-provider");
const { installStrayFileDropGuard } =
  await import("@/routes/-stray-file-drop-guard");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");
const { getChatThreadKey, toChatThreadId } =
  await import("@/lib/chat-thread-ref");
const { ChatThreadShell } = await import("./chat-thread.pending");

const threadRef = {
  scope: "global",
  threadId: toChatThreadId("thread-file-drop"),
} as const;

afterEach(() => {
  cleanup();
  mock.restore();
  useChatDraftStore.getState().clearDraft(getChatThreadKey(threadRef));
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** The thread page's wiring: the composer box keeps its own drop handlers,
 *  as `ChatInputSurface` does, and the shell widens them to the pane. */
const ThreadHarness = ({ ref }: { ref: Ref<ChatEditorController> }) => {
  const controller = useChatEditor({ threadRef });
  useImperativeHandle(ref, () => controller, [controller]);
  return (
    <ChatThreadShell
      composer={
        <div
          data-testid="composer"
          onDragOver={controller.handleDragOver}
          onDrop={controller.handleDrop}
        />
      }
      fileDrop={{
        onDragOver: controller.handleDragOver,
        onDrop: controller.handleDrop,
      }}
      headerActions={null}
      transcript={<div data-testid="transcript" />}
    />
  );
};

const mount = async () => {
  const ref = createRef<ChatEditorController>();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <FormattingProvider locale="en" timeZone="UTC">
          <ChatThreadTestRouter>
            <ChatEditorProvider>
              <ThreadHarness ref={ref} />
            </ChatEditorProvider>
          </ChatThreadTestRouter>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(ref.current?.editor?.isInitialized).toBe(true));
  return {
    ui,
    attachments: () => ref.current?.attachments ?? [],
    unmount: () => {
      ui.unmount();
      client.clear();
    },
  };
};

const fileDataTransfer = (file: File) => ({
  dropEffect: "copy",
  files: [file],
  getData: () => "",
  types: ["Files"],
});

/** `createEvent` types every event as `Event`; a drag event is a
 *  `DragEvent`, which carries the data transfer the guard writes to. */
const dropEffectOf = (event: Event) => {
  if (!(event instanceof DragEvent)) {
    throw new TypeError(`Expected a DragEvent for ${event.type}`);
  }
  return event.dataTransfer?.dropEffect;
};

const docx = () =>
  new File(["docx bytes"], "contract.docx", { type: DOCX_MIME_TYPE });

test("a docx let go over the transcript attaches and is not the browser's", async () => {
  const { ui, attachments, unmount } = await mount();
  const drop = createEvent.drop(ui.getByTestId("transcript"), {
    dataTransfer: fileDataTransfer(docx()),
  });
  fireEvent(ui.getByTestId("transcript"), drop);

  await waitFor(() => expect(attachments()).toHaveLength(1));
  expect(attachments().at(0)).toMatchObject({
    type: "file",
    filename: "contract.docx",
    mimeType: DOCX_MIME_TYPE,
  });
  expect(drop.defaultPrevented).toBe(true);
  unmount();
});

test("a docx let go over the composer attaches once, not again in the pane", async () => {
  const { ui, attachments, unmount } = await mount();
  fireEvent.drop(ui.getByTestId("composer"), {
    dataTransfer: fileDataTransfer(docx()),
  });

  await waitFor(() => expect(attachments()).toHaveLength(1));
  unmount();
});

test("a file the message cannot take is named as left out, with the reason", async () => {
  const notice = spyOn(stellaToast, "warning").mockImplementation(
    () => "notice",
  );
  const { ui, attachments, unmount } = await mount();
  fireEvent.drop(ui.getByTestId("composer"), {
    dataTransfer: fileDataTransfer(
      new File(["x"], "setup.exe", { type: "application/x-msdownload" }),
    ),
  });

  await waitFor(() => expect(notice).toHaveBeenCalledTimes(1));
  expect(notice.mock.calls.at(0)).toEqual([
    "1 file was not added",
    { description: messages.chat.filesRefused.unreadable },
  ]);
  expect(attachments()).toHaveLength(0);
  unmount();
});

test("a file dropped where no drop zone claims it never reaches the browser", () => {
  const uninstall = installStrayFileDropGuard(window);
  const outside = document.createElement("div");
  document.body.append(outside);
  const dataTransfer = fileDataTransfer(docx());

  const dragOver = createEvent.dragOver(outside, { dataTransfer });
  fireEvent(outside, dragOver);
  expect(dragOver.defaultPrevented).toBe(true);
  expect(dropEffectOf(dragOver)).toBe("none");

  const drop = createEvent.drop(outside, { dataTransfer });
  fireEvent(outside, drop);
  expect(drop.defaultPrevented).toBe(true);

  // A zone that took the drag keeps its own drop effect.
  const claim = (event: Event) => {
    event.preventDefault();
  };
  outside.addEventListener("dragover", claim);
  const claimed = createEvent.dragOver(outside, {
    dataTransfer: fileDataTransfer(docx()),
  });
  fireEvent(outside, claimed);
  expect(dropEffectOf(claimed)).not.toBe("none");

  outside.removeEventListener("dragover", claim);
  outside.remove();
  uninstall();
});
