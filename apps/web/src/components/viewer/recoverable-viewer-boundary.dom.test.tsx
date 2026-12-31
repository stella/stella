import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { browserStorage } from "@/lib/account/browser-storage";
import { PDFViewerError, ViewerWorkerError } from "@/lib/pdf/pdf-errors";

const sessionArea = () =>
  browserStorage("session") ?? panic("Test requires session browser storage");

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.defineProperty(globalThis, "__APP_COMMIT_SHA__", {
  configurable: true,
  value: "running-build",
});

const { act, Suspense } = await import("react");
const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useSuspenseQuery } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { APIError } = await import("@/lib/errors/api");
const { RecoverableViewerBoundary } =
  await import("@/components/viewer/recoverable-viewer-boundary");

const { framePart } = await import("@/components/frame-part");

const NO_BACKOFF = [0, 0] as const;
const RENDERED = "rendered file";
/**
 * React holds each Suspense reveal until this long after the last fallback
 * (`FALLBACK_THROTTLE_MS`), and every attempt the boundary mounts reveals
 * once. On the real clock three attempts spent the whole second a `findBy`
 * waits, so the tests drive a fake clock one reveal at a time.
 */
const SUSPENSE_REVEAL_THROTTLE_MS = 300;

/** Lets `attempts` mounts of the file load, fail or render. */
const settleAttempts = async (attempts: number) => {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await act(async () => {
      jest.advanceTimersByTime(SUSPENSE_REVEAL_THROTTLE_MS);
    });
  }
};

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  sessionArea().clear();
  mock.restore();
});
afterAll(async () => {
  Reflect.deleteProperty(globalThis, "__APP_COMMIT_SHA__");
  await unregisterDomEnvironment();
});

type FileSource = { load: () => Promise<string> };

/** Fails with `error` for the first `failures` loads, then succeeds. */
const flakySource = (failures: number, error: () => Error): FileSource => {
  let calls = 0;
  return {
    load: async () => {
      calls += 1;
      if (calls <= failures) {
        throw error();
      }
      return RENDERED;
    },
  };
};

const FileBody = ({ source }: { source: FileSource }) => {
  const { data } = useSuspenseQuery({
    queryKey: ["viewer-test-file"],
    queryFn: source.load,
    retry: false,
  });
  return <p>{data}</p>;
};

type MountOptions = {
  source: FileSource;
  finalFallback?: (error: Error) => ReactNode;
  onDownload?: () => void;
  onError?: (error: Error) => void;
};

const mount = ({
  source,
  finalFallback,
  onDownload,
  onError,
}: MountOptions) => {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <RecoverableViewerBoundary
          finalFallback={finalFallback}
          onDownload={onDownload}
          onError={onError}
          retryDelaysMs={NO_BACKOFF}
          surface="document-pdf"
        >
          <Suspense fallback={null}>
            <FileBody source={source} />
          </Suspense>
        </RecoverableViewerBoundary>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

const transient = () => new APIError({ status: 503, message: "unavailable" });
const expiredUrl = () =>
  new APIError({
    status: 403,
    message: "expired",
    details: { phase: "response", purpose: "display" },
  });

test("a loaded viewer still hands its error and download choice to the viewer boundary", async () => {
  const failed = new Error("Cannot display this file");
  const Viewer = framePart(
    async () => ({
      default: () => {
        throw failed;
      },
    }),
    "inline",
  );
  const onError = mock((_error: Error) => undefined);
  const onDownload = mock(() => undefined);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <RecoverableViewerBoundary
          surface="document-pdf"
          onDownload={onDownload}
          onError={onError}
          retryDelaysMs={[]}
        >
          <Viewer />
        </RecoverableViewerBoundary>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await settleAttempts(2);
  expect(screen.getByRole("alert").textContent).toContain(
    messages.fileDetail.displayFailed,
  );
  expect(onError).toHaveBeenCalledWith(failed);
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.download }),
  );
  expect(onDownload).toHaveBeenCalledTimes(1);
});

describe("RecoverableViewerBoundary", () => {
  test("heals transient failures by refetching, without showing a failure", async () => {
    const errors: Error[] = [];
    mount({
      source: flakySource(2, expiredUrl),
      onError: (error) => {
        errors.push(error);
      },
    });

    // Two failed attempts, then the one that renders.
    await settleAttempts(3);
    expect(screen.getByText(RENDERED)).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(errors).toEqual([]);
  });

  test("after automatic attempts run out, offers try again and download", async () => {
    const downloads: string[] = [];
    const errors: Error[] = [];
    // One first failure plus both automatic attempts.
    mount({
      source: flakySource(NO_BACKOFF.length + 1, transient),
      onDownload: () => {
        downloads.push("original");
      },
      onError: (error) => {
        errors.push(error);
      },
    });

    await settleAttempts(NO_BACKOFF.length + 1);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain(messages.fileDetail.displayFailed);
    expect(errors).toHaveLength(1);

    fireEvent.click(
      screen.getByRole("button", { name: messages.common.download }),
    );
    expect(downloads).toEqual(["original"]);

    fireEvent.click(
      screen.getByRole("button", { name: messages.common.tryAgain }),
    );
    await settleAttempts(1);
    expect(screen.getByText(RENDERED)).toBeDefined();
  });

  test("a final failure shows the caller's answer at once, without retrying", async () => {
    const source = flakySource(
      1,
      () => new APIError({ status: 400, message: "no rendition" }),
    );
    mount({
      source,
      finalFallback: (error) =>
        APIError.is(error) && error.status === 400 ? (
          <p data-testid="side-panel" />
        ) : undefined,
    });

    await settleAttempts(1);
    expect(screen.getByTestId("side-panel")).toBeDefined();
    expect(screen.queryByText(RENDERED)).toBeNull();
  });

  test("a final failure the caller does not recognise keeps the generic state", async () => {
    mount({
      source: flakySource(
        1,
        () => new APIError({ status: 404, message: "gone" }),
      ),
      finalFallback: () => undefined,
    });

    await settleAttempts(1);
    expect(screen.getByRole("alert").textContent).toContain(
      messages.fileDetail.displayFailed,
    );
  });

  test("a PDF worker startup failure checks the deployed version", async () => {
    const fetchVersion = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ commit: __APP_COMMIT_SHA__ })),
    );
    mount({
      source: flakySource(
        1,
        () =>
          new PDFViewerError({
            code: "LOAD_FAILED",
            message: "Failed to load PDF",
            cause: new ViewerWorkerError({ message: "", startup: true }),
          }),
      ),
    });
    await settleAttempts(1);
    expect(fetchVersion).toHaveBeenCalledTimes(1);
  });

  test("a same-build first chunk failure shows Retry, which renders the viewer", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ commit: __APP_COMMIT_SHA__ })),
    );
    mount({
      source: flakySource(
        1,
        () =>
          new TypeError("Failed to fetch dynamically imported module: /x.js"),
      ),
    });

    await settleAttempts(1);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.tryAgain }),
    );
    await settleAttempts(1);

    expect(screen.getByText(RENDERED)).toBeTruthy();
  });
});
