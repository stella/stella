import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import type { ChatThreadAccess } from "@stll/api-contract/chat-thread-shares";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/chat", width: 1280 });

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { ChatThreadShareButton } =
  await import("@/features/chat/thread-shares/chat-thread-share-button");
const enMessages = (await import("@/i18n/langs/en.json")).default;
const { toChatThreadId } = await import("@/lib/chat-thread-ref");

const THREAD_ID = toChatThreadId("00000000-0000-7000-8000-00000000c0a1");

const renderButton = ({
  access,
  threadExists = true,
}: {
  access: ChatThreadAccess;
  threadExists?: boolean;
}) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
        <TooltipProvider>
          <ChatThreadShareButton
            access={access}
            threadExists={threadExists}
            threadRef={{ scope: "global", threadId: THREAD_ID }}
          />
        </TooltipProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

describe("ChatThreadShareButton", () => {
  test("renders nothing when the thread does not exist yet or is not owned", () => {
    const empty = renderButton({
      access: { type: "owner", sharing: "private" },
      threadExists: false,
    });
    expect(empty.queryByRole("button")).toBeNull();
    cleanup();

    const viewer = renderButton({
      access: {
        type: "participant",
        role: "view",
        owner: {
          type: "member",
          id: "00000000-0000-7000-8000-0000000000a1",
          name: "Klára Dvořáková",
          image: null,
        },
        via: "member",
      },
    });
    expect(viewer.queryByRole("button")).toBeNull();
  });

  test("renders an icon-only Share button with accessible name and no active indicator when unshared", () => {
    const view = renderButton({
      access: { type: "owner", sharing: "private" },
    });

    const button = view.getByRole("button", {
      name: enMessages.chat.share.action,
    });
    expect(button.dataset["threadShare"]).toBe("share");
    expect(button.getAttribute("aria-label")).toBe(
      enMessages.chat.share.action,
    );
    expect(button.textContent.trim()).toBe("");
    expect(button.querySelector("[data-thread-share-indicator]")).toBeNull();
  });

  test("renders an icon-only Shared button with active indicator when actively shared", () => {
    const view = renderButton({
      access: { type: "owner", sharing: "shared" },
    });

    const button = view.getByRole("button", {
      name: enMessages.chat.share.shared,
    });
    expect(button.dataset["threadShare"]).toBe("shared");
    expect(button.getAttribute("aria-label")).toBe(
      enMessages.chat.share.shared,
    );
    expect(button.textContent.trim()).toBe("");
    expect(
      button.querySelector("[data-thread-share-indicator]"),
    ).not.toBeNull();
  });
});
