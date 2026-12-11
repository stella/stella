import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

// The hosted shape: the browser calls the API through the web app's own
// `/api` mount, so its image requests carry the session cookie.
const APP_ORIGIN = "https://app.example.test";
Object.assign(import.meta.env, {
  VITE_API_URL: "https://api.example.test",
  VITE_BROWSER_API_URL: `${APP_ORIGIN}/api`,
  VITE_PUBLIC_APP_URL: APP_ORIGIN,
});
GlobalRegistrator.register({ url: `${APP_ORIGIN}/chat` });

const asked: string[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) => {
    asked.push(input instanceof Request ? input.url : input.toString());
    return Response.json({ error: "unexpected request" }, { status: 599 });
  },
  { preconnect: originalFetch.preconnect },
);

const { cleanup, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { browserApiOrigin } = await import("@/lib/api-origins");
const { EAGER_MEDIA_LOADING, USER_FILE_RENDITION, useMediaSource } =
  await import("@/lib/files/api-file-source");
const { FileThumbnail } = await import("@/components/file-thumbnail");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const Probe = () => {
  const view = useMediaSource(
    {
      type: "api_file",
      file: {
        type: "user_file",
        fileId: "file_lease",
        rendition: USER_FILE_RENDITION.thumbnail,
      },
    },
    EAGER_MEDIA_LOADING,
  );
  return view.status === "ready" ? (
    <img alt="lease" src={view.src} />
  ) : (
    <output>{view.status}</output>
  );
};

test("the deployment reaches the API on the page's own origin", () => {
  expect(browserApiOrigin()).toBe("same-origin");
});

test("an API image loads from its API URL at once, asking for no link", () => {
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>,
  );

  expect(view.getByAltText("lease").getAttribute("src")).toBe(
    `${APP_ORIGIN}/api/v1/user-files/file_lease/thumbnail`,
  );
  expect(asked).toEqual([]);
  client.clear();
});

test("a matter file thumbnail loads from its API URL at once, asking for no link", () => {
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <FileThumbnail
        alt="scan.png"
        fallbackIcon={<svg />}
        fieldId="field_scan"
        hasThumbnail
        workspaceId="matter_lease"
      />
    </QueryClientProvider>,
  );

  const image = view.getByAltText("scan.png");
  expect(image.getAttribute("src")).toBe(
    `${APP_ORIGIN}/api/v1/files/matter_lease/thumbnail/field_scan`,
  );
  expect(image.getAttribute("loading")).toBe("lazy");
  expect(asked).toEqual([]);
  client.clear();
});
