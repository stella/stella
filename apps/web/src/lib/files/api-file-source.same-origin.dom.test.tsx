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

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { browserApiOrigin } = await import("@/lib/api-origins");
const { EAGER_MEDIA_LOADING, USER_FILE_RENDITION, useMediaSource } =
  await import("@/lib/files/api-file-source");
const { FileThumbnail } = await import("@/components/file-thumbnail");
const { useState } = await import("react");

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
    <img alt="lease" onError={view.onError} src={view.src} />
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

test("a matter file thumbnail loads from its API URL at once, watching nothing and asking for no link", () => {
  const client = new QueryClient();
  const observed: Element[] = [];
  const originalObserver = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class extends originalObserver {
    override observe(target: Element) {
      observed.push(target);
      super.observe(target);
    }
  };
  try {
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
    // The image's own lazy loading defers it; no box is watched.
    expect(observed).toEqual([]);
    client.clear();
  } finally {
    globalThis.IntersectionObserver = originalObserver;
  }
});

test("an API image that fails to load is unavailable, and no link is asked for", () => {
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>,
  );

  act(() => {
    fireEvent.error(view.getByAltText("lease"));
  });

  expect(view.getByText("unavailable")).toBeDefined();
  expect(asked).toEqual([]);
  client.clear();
});

/** A lazily loaded source whose box is always given, as a list row's is. */
const LazyProbe = () => {
  const [box, setBox] = useState<HTMLSpanElement | null>(null);
  const view = useMediaSource(
    {
      type: "api_file",
      file: {
        type: "user_file",
        fileId: "file_lease",
        rendition: USER_FILE_RENDITION.thumbnail,
      },
    },
    { type: "lazy", element: box },
  );
  return (
    <span ref={setBox}>
      {view.status === "ready" ? <img alt="lazy" src={view.src} /> : null}
    </span>
  );
};

test("a lazily loaded API image watches no box when it needs no link", () => {
  const observed: Element[] = [];
  const originalObserver = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class extends originalObserver {
    override observe(target: Element) {
      observed.push(target);
      super.observe(target);
    }
  };
  try {
    const client = new QueryClient();
    const view = render(
      <QueryClientProvider client={client}>
        <LazyProbe />
      </QueryClientProvider>,
    );

    expect(view.getByAltText("lazy").getAttribute("src")).toBe(
      `${APP_ORIGIN}/api/v1/user-files/file_lease/thumbnail`,
    );
    expect(observed).toEqual([]);
    client.clear();
  } finally {
    globalThis.IntersectionObserver = originalObserver;
  }
});
