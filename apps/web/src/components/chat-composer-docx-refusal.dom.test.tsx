import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { afterAll, afterEach, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import {
  DOCUMENT_PROCESSING_LIMIT_EXCEEDED_CODE,
  SERVICE_BUSY_CODE,
} from "@stll/api-contract/error";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { FormattingProvider } from "@/i18n/formatting-context";
import enMessages from "@/i18n/langs/en.json";
import { userErrorMessage } from "@/lib/errors/user-safe";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { CHAT_SEND_KEPT, ChatEditorProvider, useChatEditor } =
  await import("@/components/chat-editor-provider");
const { createChatThreadId } = await import("@/lib/chat-thread-ref");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const makeWrapper = () => {
  const queryClient = new QueryClient();
  return ({ children }: { children: ReactNode }) => {
    const rootRoute = createRootRoute({
      component: () => (
        <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
          <FormattingProvider>
            <QueryClientProvider client={queryClient}>
              <ChatEditorProvider threadKey="test-docx-refusal">
                {children}
              </ChatEditorProvider>
            </QueryClientProvider>
          </FormattingProvider>
        </IntlProvider>
      ),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    return <RouterProvider router={router} />;
  };
};

test.each([
  {
    name: "503 service_busy",
    status: 503,
    code: SERVICE_BUSY_CODE,
    serverMessage:
      "Documents are taking longer than usual. Try again in a moment.",
    expectedUserMessage:
      "Documents are taking longer than usual. Try again in a moment.",
  },
  {
    name: "422 document_processing_limit_exceeded",
    status: 422,
    code: DOCUMENT_PROCESSING_LIMIT_EXCEEDED_CODE,
    serverMessage: "This document is too large to read.",
    expectedUserMessage: "This document is too large to read.",
  },
])(
  "chat composer keeps typed text and attached Word file and shows localized copy on $name",
  async ({ status, code, serverMessage, expectedUserMessage }) => {
    const wrapper = makeWrapper();
    const threadRef = {
      scope: "global",
      threadId: createChatThreadId(),
    } as const;
    const { result } = renderHook(() => useChatEditor({ threadRef }), {
      wrapper,
    });
    await waitFor(() => {
      expect(result.current).not.toBeNull();
    });

    const docxFile = new File(
      [new Uint8Array([0x50, 0x4b, 0x03, 0x04])],
      "contract.docx",
      {
        type: DOCX_MIME_TYPE,
      },
    );

    await act(async () => {
      result.current.editor?.commands.setContent(
        "<p>Please review clause 4.</p>",
      );
      result.current.handleDrop({
        preventDefault: () => undefined,
        stopPropagation: () => undefined,
        dataTransfer: { files: [docxFile], getData: () => "" },
      } as unknown as React.DragEvent);
    });

    expect(result.current.editor?.getText()).toContain(
      "Please review clause 4.",
    );
    expect(result.current.attachments).toHaveLength(1);
    expect(result.current.attachments[0]?.file.name).toBe("contract.docx");

    let shownError = "";
    await act(async () => {
      await result.current.submit(async () => {
        shownError = userErrorMessage(
          { status, value: { code, message: serverMessage } },
          "fallback",
        );
        return CHAT_SEND_KEPT;
      });
    });

    // Both the typed prompt and the attached Word document remain in the composer.
    expect(result.current.editor?.getText()).toContain(
      "Please review clause 4.",
    );
    expect(result.current.attachments).toHaveLength(1);
    expect(result.current.attachments[0]?.file.name).toBe("contract.docx");
    expect(shownError).toBe(expectedUserMessage);
  },
);
