import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

// The test setup's default deployment: the API is on another origin than
// the page, so a thumbnail loads from the storage link the API answers.
GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { FileThumbnail, FileThumbnailIcon } =
  await import("@/components/file-thumbnail");

const THUMBNAIL_PATH = "/v1/files/matter_lease/thumbnail/field_scan";
const STORAGE_URL = "https://documents.example.test/scan.webp";

/** Elements the page asked to observe, revealed on demand. */
const observed: { target: Element; reveal: () => void }[] = [];
/** How many times the page let go of an observer. */
const disconnects = { count: 0 };
const originalObserver = globalThis.IntersectionObserver;
class VisibilityObserver implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = "0px";
  readonly scrollMargin = "0px";
  readonly thresholds = [0];
  private readonly callback: IntersectionObserverCallback;
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
  }
  observe(target: Element) {
    observed.push({
      target,
      reveal: () => {
        const bounds = target.getBoundingClientRect();
        this.callback(
          [
            {
              target,
              isIntersecting: true,
              intersectionRatio: 1,
              time: 0,
              boundingClientRect: bounds,
              intersectionRect: bounds,
              rootBounds: null,
            },
          ],
          this,
        );
      },
    });
  }
  unobserve() {}
  disconnect() {
    disconnects.count += 1;
  }
  takeRecords() {
    return [];
  }
}
globalThis.IntersectionObserver = VisibilityObserver;

const asked: { path: string; credentials: RequestCredentials | undefined }[] =
  [];
const originalFetch = globalThis.fetch;
beforeEach(() => {
  asked.length = 0;
  observed.length = 0;
  disconnects.count = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : input.toString(),
      );
      asked.push({
        path: `${url.pathname}${url.search}`,
        credentials: init?.credentials,
      });
      return Response.json({
        url: STORAGE_URL,
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  globalThis.IntersectionObserver = originalObserver;
  await unregisterDomEnvironment();
});

const revealAll = () => {
  act(() => {
    for (const { reveal } of observed) {
      reveal();
    }
  });
};

const thumbnail = {
  fieldId: "field_scan",
  hasThumbnail: true,
  workspaceId: "matter_lease",
};

test("a matter file thumbnail asks for its storage link once it nears the viewport, then shows it", async () => {
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <FileThumbnail
        alt="scan.png"
        fallbackIcon={<svg data-testid="type-icon" />}
        placeholder="data:image/png;base64,AAAA"
        {...thumbnail}
      />
    </QueryClientProvider>,
  );

  // Off screen it holds its blur and asks for nothing.
  expect(view.queryByAltText("scan.png")).toBeNull();
  expect(view.queryByTestId("type-icon")).toBeNull();
  expect(asked).toEqual([]);

  revealAll();
  const image = await view.findByAltText("scan.png");

  expect(image.tagName).toBe("IMG");
  expect(image.getAttribute("src")).toBe(STORAGE_URL);
  expect(asked).toEqual([
    { path: `${THUMBNAIL_PATH}?delivery=link`, credentials: "include" },
  ]);

  // A picture storage will not serve falls back to the file's icon.
  act(() => {
    fireEvent.error(image);
  });
  expect(view.getByTestId("type-icon")).toBeDefined();
  expect(asked).toHaveLength(1);
  client.clear();
});

test("the icon-sized thumbnail keeps its box while the link arrives and after a failure", async () => {
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <FileThumbnailIcon
        className="size-4 shrink-0"
        fallbackIcon={<svg data-testid="type-icon" />}
        {...thumbnail}
      />
    </QueryClientProvider>,
  );
  const box = view.container.querySelector<HTMLElement>("[data-thumbnail]");
  expect(box?.dataset["thumbnail"]).toBe("pending");

  revealAll();
  const image = await view.findByRole("presentation");
  expect(image.getAttribute("src")).toBe(STORAGE_URL);

  act(() => {
    fireEvent.error(image);
  });
  // The same box, now holding the type icon: nothing is asked again.
  expect(view.container.querySelector("[data-thumbnail]")).toBe(box);
  expect(box?.dataset["thumbnail"]).toBe("unavailable");
  expect(view.getByTestId("type-icon")).toBeDefined();
  expect(asked).toHaveLength(1);
  client.clear();
});

test("a thumbnail stops watching the viewport once revealed, and lets go of its observer on unmount", async () => {
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <FileThumbnail
        alt="scan.png"
        fallbackIcon={<svg data-testid="type-icon" />}
        {...thumbnail}
      />
    </QueryClientProvider>,
  );
  expect(disconnects.count).toBe(0);

  revealAll();
  await view.findByAltText("scan.png");
  expect(disconnects.count).toBe(1);

  view.unmount();
  expect(disconnects.count).toBe(2);
  client.clear();
});
