import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { MediaSource } from "@/lib/files/api-file-source";

// The test setup's default deployment: no browser API mount, so the API is
// on another origin than the page and image requests carry no cookie.
GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { browserApiOrigin } = await import("@/lib/api-origins");
const { EAGER_MEDIA_LOADING, USER_FILE_RENDITION, useMediaSource } =
  await import("@/lib/files/api-file-source");

const THUMBNAIL_PATH = "/v1/user-files/file_lease/thumbnail";
const storageUrl = (n: number) =>
  `https://documents.example.test/thumb-${String(n)}.webp`;

/** The API as the test sets it: every link it answered, and how it answers. */
const api: {
  answer: "link" | "not_found";
  asked: { path: string; credentials: RequestCredentials | undefined }[];
} = { answer: "link", asked: [] };

const originalFetch = globalThis.fetch;
beforeEach(() => {
  api.answer = "link";
  api.asked = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : input.toString(),
      );
      api.asked.push({ path: url.pathname, credentials: init?.credentials });
      if (url.searchParams.get("delivery") !== "link") {
        return Response.json({ error: "unexpected request" }, { status: 599 });
      }
      return api.answer === "link"
        ? Response.json({
            url: storageUrl(api.asked.length),
            expiresAt: "2099-01-01T00:00:00.000Z",
          })
        : Response.json(
            { error: { code: "not_found", message: "Not found" } },
            { status: 404 },
          );
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const thumbnail: MediaSource = {
  type: "api_file",
  file: {
    type: "user_file",
    fileId: "file_lease",
    rendition: USER_FILE_RENDITION.thumbnail,
  },
};

const Probe = ({ label }: { label: string }) => {
  const view = useMediaSource(thumbnail, EAGER_MEDIA_LOADING);
  return view.status === "ready" ? (
    <img alt={label} onError={view.onError} src={view.src} />
  ) : (
    <output aria-label={label}>{view.status}</output>
  );
};

const renderProbe = (client: InstanceType<typeof QueryClient>, label: string) =>
  render(
    <QueryClientProvider client={client}>
      <Probe label={label} />
    </QueryClientProvider>,
  );

test("the test deployment reaches the API on another origin", () => {
  expect(browserApiOrigin()).toBe("cross-origin");
});

test("an API image loads from the link a credentialed request answers, never from the API URL", async () => {
  const client = new QueryClient();
  const view = renderProbe(client, "lease");

  expect(view.getByLabelText("lease").textContent).toBe("pending");
  const image = await view.findByAltText("lease");

  expect(image.getAttribute("src")).toBe(storageUrl(1));
  expect(api.asked).toEqual([{ path: THUMBNAIL_PATH, credentials: "include" }]);
  client.clear();
});

test("a link still fresh is reused by the next element that shows the file", async () => {
  const client = new QueryClient();
  const first = renderProbe(client, "first");
  await first.findByAltText("first");
  first.unmount();

  const second = renderProbe(client, "second");

  expect(second.getByAltText("second").getAttribute("src")).toBe(storageUrl(1));
  expect(api.asked).toHaveLength(1);
  client.clear();
});

test("a link whose image fails is shown as unavailable and asked for again by the next element", async () => {
  const client = new QueryClient();
  const first = renderProbe(client, "first");
  const failed = await first.findByAltText("first");

  act(() => {
    fireEvent.error(failed);
  });

  expect(first.getByLabelText("first").textContent).toBe("unavailable");
  // The failing element does not ask again by itself.
  expect(api.asked).toHaveLength(1);
  first.unmount();

  const second = renderProbe(client, "second");
  // The dropped link is never tried again.
  expect(second.getByLabelText("second").textContent).toBe("pending");
  const retried = await second.findByAltText("second");
  expect(retried.getAttribute("src")).toBe(storageUrl(2));
  expect(api.asked).toHaveLength(2);
  client.clear();
});

test("a file the API does not answer for is unavailable", async () => {
  api.answer = "not_found";
  const client = new QueryClient();
  const view = renderProbe(client, "gone");

  await waitFor(() => {
    expect(view.getByLabelText("gone").textContent).toBe("unavailable");
  });
  client.clear();
});
