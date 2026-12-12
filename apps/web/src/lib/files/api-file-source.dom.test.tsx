import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  test,
} from "bun:test";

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
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const {
  EAGER_MEDIA_LOADING,
  storageLinkOptions,
  USER_FILE_RENDITION,
  useMediaSource,
} = await import("@/lib/files/api-file-source");

const THUMBNAIL_PATH = "/v1/user-files/file_lease/thumbnail";
const storageUrl = (n: number) =>
  `https://documents.example.test/thumb-${String(n)}.webp`;

/** How the API answers one link request. */
type Answer =
  | { type: "link"; expiresAt: string }
  | { type: "malformed" }
  | { type: "not_found" }
  | { type: "unavailable" };

const LASTING_LINK = {
  type: "link",
  expiresAt: "2099-01-01T00:00:00.000Z",
} as const satisfies Answer;

/**
 * The API as the test sets it: every link request it got, the answers it
 * gives in turn (then lasting links), and an optional gate each request
 * waits on before it is answered.
 */
const api: {
  answers: Answer[];
  asked: { path: string; credentials: RequestCredentials | undefined }[];
  gate: Promise<undefined> | null;
  signals: (AbortSignal | null | undefined)[];
} = { answers: [], asked: [], gate: null, signals: [] };

const respond = (answer: Answer, n: number): Response => {
  switch (answer.type) {
    case "link":
      return Response.json({ url: storageUrl(n), expiresAt: answer.expiresAt });
    case "malformed":
      return Response.json({ url: n, expiresAt: "soon" });
    case "not_found":
      return Response.json(
        { error: { code: "not_found", message: "Not found" } },
        { status: 404 },
      );
    case "unavailable":
      return Response.json(
        { error: { code: "unavailable", message: "Try again" } },
        { status: 503 },
      );
    default:
      answer satisfies never;
      return Response.json({ error: "unexpected answer" }, { status: 599 });
  }
};

const originalFetch = globalThis.fetch;
beforeEach(() => {
  api.answers = [];
  api.asked = [];
  api.gate = null;
  api.signals = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : input.toString(),
      );
      api.asked.push({ path: url.pathname, credentials: init?.credentials });
      api.signals.push(init?.signal);
      const n = api.asked.length;
      if (url.searchParams.get("delivery") !== "link") {
        return Response.json({ error: "unexpected request" }, { status: 599 });
      }
      const answer = api.answers.shift() ?? LASTING_LINK;
      await api.gate;
      return respond(answer, n);
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  cleanup();
  setSystemTime();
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

const renderProbe = (
  client: InstanceType<typeof QueryClient>,
  label: string,
  captured: unknown[] = [],
) => {
  const analytics = {
    ...noopAnalytics,
    captureError: (error: unknown) => {
      captured.push(error);
    },
  };
  const Providers = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <AnalyticsContext value={analytics}>{children}</AnalyticsContext>
    </QueryClientProvider>
  );
  return render(<Probe label={label} />, { wrapper: Providers });
};

const NOW = new Date("2031-04-02T08:00:00.000Z");

/**
 * A link that storage honours for `seconds` after NOW, the clock these tests
 * set: too short to have a reuse window.
 */
const shortLink = (seconds: number): Answer => ({
  type: "link",
  expiresAt: new Date(NOW.getTime() + seconds * 1000).toISOString(),
});

const gated = () => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  api.gate = promise;
  return () => {
    api.gate = null;
    resolve(undefined);
  };
};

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

test("a link is held only while shown: once its last element unmounts, the next one asks the API", async () => {
  const client = new QueryClient();
  const { queryKey } = storageLinkOptions({
    file: thumbnail.file,
    generation: 0,
    now: () => 0,
  });
  const first = renderProbe(client, "first");
  await first.findByAltText("first");
  expect(client.getQueryData(queryKey)).toBeDefined();

  first.unmount();
  await waitFor(() => {
    expect(client.getQueryData(queryKey)).toBeUndefined();
  });

  const second = renderProbe(client, "second");
  expect(second.getByLabelText("second").textContent).toBe("pending");
  expect((await second.findByAltText("second")).getAttribute("src")).toBe(
    storageUrl(2),
  );
  expect(api.asked).toHaveLength(2);
  client.clear();
});

test("elements showing the same file together share one link request", async () => {
  const open = gated();
  const client = new QueryClient();
  const first = renderProbe(client, "first");
  const second = renderProbe(client, "second");
  open();

  expect((await first.findByAltText("first")).getAttribute("src")).toBe(
    storageUrl(1),
  );
  expect((await second.findByAltText("second")).getAttribute("src")).toBe(
    storageUrl(1),
  );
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
  api.answers = [{ type: "not_found" }];
  const client = new QueryClient();
  const view = renderProbe(client, "gone");

  await waitFor(() => {
    expect(view.getByLabelText("gone").textContent).toBe("unavailable");
  });
  client.clear();
});

test("a shared link that fails is renewed once, and a renewed link that fails is final", async () => {
  const client = new QueryClient();
  const first = renderProbe(client, "first");
  await first.findByAltText("first");

  // Shared with the element already showing it: it may have run out since.
  const second = renderProbe(client, "second");
  expect((await second.findByAltText("second")).getAttribute("src")).toBe(
    storageUrl(1),
  );
  expect(api.asked).toHaveLength(1);
  act(() => {
    fireEvent.error(second.getByAltText("second"));
  });
  const renewed = await second.findByAltText("second");
  expect(renewed.getAttribute("src")).toBe(storageUrl(2));

  // Fetched for this element a moment ago: the file, not the link, fails.
  act(() => {
    fireEvent.error(renewed);
  });
  expect(second.getByLabelText("second").textContent).toBe("unavailable");
  // No further link is on its way.
  expect(client.isFetching()).toBe(0);
  expect(api.asked).toHaveLength(2);
  client.clear();
});

test("media held unplayed past its link's lifetime asks for a fresh link when it plays", async () => {
  setSystemTime(NOW);
  const client = new QueryClient();
  const view = renderProbe(client, "hearing");
  await view.findByAltText("hearing");

  setSystemTime(new Date(NOW.getTime() + 20 * 60_000));
  act(() => {
    fireEvent.error(view.getByAltText("hearing"));
  });
  const renewed = await view.findByAltText("hearing");
  expect(renewed.getAttribute("src")).toBe(storageUrl(2));

  act(() => {
    fireEvent.error(renewed);
  });
  expect(view.getByLabelText("hearing").textContent).toBe("unavailable");
  expect(api.asked).toHaveLength(2);
  client.clear();
});

test("a stale link waits for its replacement and is never shown", async () => {
  setSystemTime(NOW);
  api.answers = [shortLink(30)];
  const client = new QueryClient();
  const first = renderProbe(client, "first");
  expect((await first.findByAltText("first")).getAttribute("src")).toBe(
    storageUrl(1),
  );

  const open = gated();
  const second = renderProbe(client, "second");
  await waitFor(() => {
    expect(api.asked).toHaveLength(2);
  });
  expect(second.getByLabelText("second").textContent).toBe("pending");
  expect(second.queryByAltText("second")).toBeNull();
  open();
  expect((await second.findByAltText("second")).getAttribute("src")).toBe(
    storageUrl(2),
  );
  client.clear();
});

const Pair = () => (
  <>
    <Probe label="first" />
    <Probe label="second" />
  </>
);

test("elements of one file mounted in the same render share one link request", async () => {
  const client = new QueryClient();
  const view = render(<Pair />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <AnalyticsContext value={noopAnalytics}>{children}</AnalyticsContext>
      </QueryClientProvider>
    ),
  });

  expect((await view.findByAltText("first")).getAttribute("src")).toBe(
    storageUrl(1),
  );
  expect((await view.findByAltText("second")).getAttribute("src")).toBe(
    storageUrl(1),
  );
  expect(api.asked).toHaveLength(1);
  client.clear();
});

test("an element showing a link keeps it while another element renews it", async () => {
  setSystemTime(NOW);
  api.answers = [shortLink(30)];
  const client = new QueryClient();
  const first = renderProbe(client, "first");
  expect((await first.findByAltText("first")).getAttribute("src")).toBe(
    storageUrl(1),
  );

  const open = gated();
  const second = renderProbe(client, "second");
  await waitFor(() => {
    expect(api.asked).toHaveLength(2);
  });
  // The shown medium stays mounted while the new link is on its way.
  expect(first.getByAltText("first").getAttribute("src")).toBe(storageUrl(1));
  expect(second.getByLabelText("second").textContent).toBe("pending");

  open();
  expect((await second.findByAltText("second")).getAttribute("src")).toBe(
    storageUrl(2),
  );
  // Nor does the renewed link replace it.
  expect(first.getByAltText("first").getAttribute("src")).toBe(storageUrl(1));
  client.clear();
});

test("an element whose shown link fails takes the one another element renewed", async () => {
  setSystemTime(NOW);
  api.answers = [shortLink(30)];
  const client = new QueryClient();
  const first = renderProbe(client, "first");
  await first.findByAltText("first");
  const second = renderProbe(client, "second");
  expect((await second.findByAltText("second")).getAttribute("src")).toBe(
    storageUrl(2),
  );

  // Past the time its own link counted as just issued.
  setSystemTime(new Date(NOW.getTime() + 60_000));
  act(() => {
    fireEvent.error(first.getByAltText("first"));
  });

  expect((await first.findByAltText("first")).getAttribute("src")).toBe(
    storageUrl(2),
  );
  expect(api.asked).toHaveLength(2);
  client.clear();
});

test("a link that failed is never joined again, so a failing element moves on to a fresh one", async () => {
  setSystemTime(NOW);
  // Generation 0 may be reused for 90 seconds.
  api.answers = [shortLink(150)];
  const client = new QueryClient();
  const first = renderProbe(client, "first");
  expect((await first.findByAltText("first")).getAttribute("src")).toBe(
    storageUrl(1),
  );

  // Joined, not issued for it: its failure renews to generation 1.
  setSystemTime(new Date(NOW.getTime() + 60_000));
  const second = renderProbe(client, "second");
  expect(second.getByAltText("second").getAttribute("src")).toBe(storageUrl(1));
  act(() => {
    fireEvent.error(second.getByAltText("second"));
  });
  expect((await second.findByAltText("second")).getAttribute("src")).toBe(
    storageUrl(2),
  );

  // Generation 0 is still in its reuse window, but it failed.
  const third = renderProbe(client, "third");
  expect(third.getByAltText("third").getAttribute("src")).toBe(storageUrl(2));

  // Past the time generation 0 counted as issued for the first element.
  setSystemTime(new Date(NOW.getTime() + 120_000));
  act(() => {
    fireEvent.error(first.getByAltText("first"));
  });
  expect(first.getByAltText("first").getAttribute("src")).toBe(storageUrl(2));
  act(() => {
    fireEvent.error(first.getByAltText("first"));
  });
  expect((await first.findByAltText("first")).getAttribute("src")).toBe(
    storageUrl(3),
  );
  expect(api.asked).toHaveLength(3);
  client.clear();
});

test("a stale link whose replacement cannot be had is unavailable, not reused", async () => {
  setSystemTime(NOW);
  api.answers = [shortLink(30), { type: "unavailable" }];
  const client = new QueryClient();
  const first = renderProbe(client, "first");
  await first.findByAltText("first");

  const second = renderProbe(client, "second");
  await waitFor(() => {
    expect(second.getByLabelText("second").textContent).toBe("unavailable");
  });
  expect(api.asked).toHaveLength(2);
  client.clear();
});

test("a link answer of the wrong shape is unavailable and reported", async () => {
  api.answers = [{ type: "malformed" }];
  const captured: unknown[] = [];
  const client = new QueryClient();
  const view = renderProbe(client, "lease", captured);

  await waitFor(() => {
    expect(view.getByLabelText("lease").textContent).toBe("unavailable");
  });
  await waitFor(() => {
    expect(captured).toHaveLength(1);
  });
  client.clear();
});

test("an element unmounted while its link is on its way cancels the request and reports nothing", async () => {
  const open = gated();
  const captured: unknown[] = [];
  const client = new QueryClient();
  const view = renderProbe(client, "leaving", captured);
  await waitFor(() => {
    expect(api.signals).toHaveLength(1);
  });
  const signal = api.signals.at(0);
  expect(signal?.aborted).toBe(false);

  view.unmount();

  expect(signal?.aborted).toBe(true);
  open();
  await waitFor(() => {
    expect(client.isFetching()).toBe(0);
  });
  expect(captured).toEqual([]);
  client.clear();
});
