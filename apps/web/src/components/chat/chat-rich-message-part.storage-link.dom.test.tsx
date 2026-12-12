import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";

import { USER_FILE_URL_PREFIX } from "@stll/api-contract/user-file-url";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { RichChatPart } from "@/components/chat/chat-rich-message-part";

// The test setup's default deployment: the API is on another origin than the
// page, so a stored file plays through a storage link.
GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const NOW = new Date("2031-04-02T08:00:00.000Z");
const storageUrl = (n: number) =>
  `https://documents.example.test/hearing-${String(n)}.mp4`;

// The first link storage honours for 30 seconds, too short to be reused, so
// an element mounting later is issued its own; later links last.
let linkRequests = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.searchParams.get("delivery") !== "link") {
      return Response.json({ error: "unexpected request" }, { status: 599 });
    }
    linkRequests += 1;
    return Response.json({
      url: storageUrl(linkRequests),
      expiresAt:
        linkRequests === 1
          ? new Date(NOW.getTime() + 30_000).toISOString()
          : "2099-01-01T00:00:00.000Z",
    });
  },
  { preconnect: originalFetch.preconnect },
);

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { toSafeId } = await import("@/lib/safe-id");
const { ChatRichMessagePart } =
  await import("@/components/chat/chat-rich-message-part");
const messages = (await import("@/i18n/langs/en.json")).default;

afterEach(() => {
  cleanup();
  setSystemTime();
  linkRequests = 0;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const threadRef = {
  scope: "global",
  threadId: toSafeId<"chatThread">("019df73f-4d68-7002-956c-4e11ad647dab"),
} as const;

const videoPart = {
  type: "video",
  source: {
    type: "url",
    value: `${USER_FILE_URL_PREFIX}file_hearing`,
    mimeType: "video/mp4",
  },
} as const satisfies RichChatPart;

const renderVideo = (client: InstanceType<typeof QueryClient>) => {
  const { container } = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatRichMessagePart part={videoPart} threadRef={threadRef} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return () => within(container).getByLabelText(messages.chat.videoContent);
};

const sourceOf = (video: HTMLElement) =>
  video.querySelector("source")?.getAttribute("src");

test("a video whose source fails restarts on the link another video renewed", async () => {
  setSystemTime(NOW);
  const client = new QueryClient();
  const first = renderVideo(client);
  await waitFor(() => {
    expect(sourceOf(first())).toBe(storageUrl(1));
  });
  const failed = first();

  setSystemTime(new Date(NOW.getTime() + 60_000));
  const second = renderVideo(client);
  await waitFor(() => {
    expect(sourceOf(second())).toBe(storageUrl(2));
  });

  const failedSource =
    failed.querySelector("source") ?? panic("The video renders its source");
  act(() => {
    fireEvent.error(failedSource);
  });

  // Only a new element selects its source again; the failed one would keep
  // the resource it could not load.
  const renewed = first();
  expect(renewed).not.toBe(failed);
  expect(sourceOf(renewed)).toBe(storageUrl(2));
  expect(linkRequests).toBe(2);
  client.clear();
});
