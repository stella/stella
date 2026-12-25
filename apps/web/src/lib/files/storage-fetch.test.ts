import { afterEach, describe, expect, mock, test } from "bun:test";

import { LINK_DELIVERY } from "@stll/api-contract/storage-link";

import messages from "@/i18n/langs/en.json";
import {
  isPageStoring,
  pageWorkFailures,
  pageWorkUnderWay,
} from "@/lib/account/page-work";
import { externalApiOrigin } from "@/lib/api-origins";
import { APIError, isSessionRefusal } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import {
  fetchAuthenticatedDownload,
  fetchDeliveredFile,
  fetchStorageArrayBuffer,
  fetchStoredFileByLink,
  FILE_URL_REFUSAL_CODE,
} from "@/lib/files/storage-fetch";

const originalFetch = globalThis.fetch;
const DELIVERY_URL = `${externalApiOrigin()}/v1/file-content/delivery/grant`;
type FetchHandler = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("storage fetches", () => {
  test("returns the response body and forwards the abort signal", async () => {
    const controller = new AbortController();
    const response = new Response("hello");
    let request: Parameters<FetchHandler> | undefined;
    setFetch(
      mock(async (...args: Parameters<FetchHandler>) => {
        request = args;
        return response;
      }),
    );

    const buffer = await fetchStorageArrayBuffer("https://storage.local/file", {
      signal: controller.signal,
      purpose: "display",
    });

    expect(new TextDecoder().decode(buffer)).toBe("hello");
    expect(request).toBeDefined();
    const [url, init] = request ?? [];
    expect(url).toBe("https://storage.local/file");
    expect(init).toMatchObject({ timeoutMs: 60_000 });
    controller.abort();
    expect(init?.signal?.aborted).toBe(true);
  });

  test("preserves storage HTTP status failures", async () => {
    setFetch(mock(async () => new Response("denied", { status: 403 })));

    const error = await catchError(
      async () =>
        await fetchStorageArrayBuffer("https://storage.local/file", {
          signal: new AbortController().signal,
          purpose: "download",
        }),
    );

    expect(APIError.is(error)).toBe(true);
    expect(error).toMatchObject({
      status: 403,
      details: { phase: "response", purpose: "download" },
    });
  });

  test("wraps pre-response storage network failures without raw browser text", async () => {
    setFetch(
      mock(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );

    const error = await catchError(
      async () =>
        await fetchStorageArrayBuffer("https://storage.local/file", {
          signal: new AbortController().signal,
          purpose: "display",
        }),
    );

    expect(APIError.is(error)).toBe(true);
    expect(error).toMatchObject({
      status: 0,
      transportKind: "network",
      message: messages.common.networkError,
      details: {
        causeType: "TypeError",
        phase: "response",
        purpose: "display",
      },
    });
    expect(
      error instanceof Error ? error.message : String(error),
    ).not.toContain("Failed to fetch");
    expect(JSON.stringify(error)).not.toContain("Failed to fetch");
  });

  test("names a storage fetch that ran out of time as a timeout", async () => {
    setFetch(
      mock(async () => {
        throw new DOMException("Fetch timed out", "TimeoutError");
      }),
    );

    const error = await catchError(
      async () =>
        await fetchStorageArrayBuffer("https://storage.example.test/file", {
          signal: new AbortController().signal,
          purpose: "display",
        }),
    );

    expect(error).toMatchObject({
      status: 0,
      transportKind: "timeout",
      message: messages.transportErrors.timeout,
    });
  });

  test("wraps response body storage network failures", async () => {
    const response = new Response(
      new ReadableStream({
        pull(stream) {
          stream.error(
            new TypeError("NetworkError when attempting to fetch resource."),
          );
        },
      }),
    );
    setFetch(mock(async () => response));

    const error = await catchError(
      async () =>
        await fetchStorageArrayBuffer("https://storage.local/file", {
          signal: new AbortController().signal,
          purpose: "native-display",
        }),
    );

    expect(APIError.is(error)).toBe(true);
    expect(error).toMatchObject({
      status: 0,
      transportKind: "network",
      message: messages.common.networkError,
      details: {
        causeType: "TypeError",
        phase: "body",
        purpose: "native-display",
      },
    });
    expect(JSON.stringify(error)).not.toContain(
      "NetworkError when attempting to fetch resource.",
    );
  });

  test("rethrows aborted fetch and body-read errors", async () => {
    const fetchAbort = new DOMException("Aborted", "AbortError");
    const fetchController = new AbortController();
    fetchController.abort();
    setFetch(
      mock(async () => {
        throw fetchAbort;
      }),
    );

    const fetchError = await catchError(
      async () =>
        await fetchStorageArrayBuffer("https://storage.local/file", {
          signal: fetchController.signal,
          purpose: "display",
        }),
    );

    expect(fetchError).toBe(fetchAbort);

    const bodyAbort = new DOMException("Aborted", "AbortError");
    const bodyController = new AbortController();
    setFetch(
      mock(
        async () =>
          new Response(
            new ReadableStream(
              {
                pull() {
                  bodyController.abort(bodyAbort);
                },
              },
              { highWaterMark: 0 },
            ),
          ),
      ),
    );

    const bodyError = await catchError(
      async () =>
        await fetchStorageArrayBuffer("https://storage.local/file", {
          signal: bodyController.signal,
          purpose: "download",
        }),
    );

    expect(bodyError).toBe(bodyAbort);
  });
});

describe("a file URL that answers with a refusal", () => {
  const STORAGE_URL = "https://storage.local/file";
  const FALLBACK = "The file could not be downloaded.";

  const refusal = (status: number, redirected: boolean) =>
    Object.defineProperty(new Response("denied", { status }), "redirected", {
      value: redirected,
    });

  const refused = [
    {
      hop: "storage, asked directly",
      url: STORAGE_URL,
      redirected: false,
      code: FILE_URL_REFUSAL_CODE.storage,
    },
    {
      hop: "storage, behind the delivery route",
      url: DELIVERY_URL,
      redirected: true,
      code: FILE_URL_REFUSAL_CODE.storage,
    },
    {
      hop: "the delivery route",
      url: DELIVERY_URL,
      redirected: false,
      code: FILE_URL_REFUSAL_CODE.delivery,
    },
  ];

  const readers = {
    fetchDeliveredFile: async (url: string) => {
      const result = await fetchDeliveredFile(url);
      return result.isErr() ? result.error : undefined;
    },
    fetchStorageArrayBuffer: async (url: string) =>
      await catchError(
        async () =>
          await fetchStorageArrayBuffer(url, {
            signal: new AbortController().signal,
            purpose: "download",
          }),
      ),
  };

  for (const [reader, read] of Object.entries(readers)) {
    test(`${reader}: requests the signed destination directly without ambient credentials`, async () => {
      const requests: string[] = [];
      const linkUrl = `${DELIVERY_URL}?delivery=${LINK_DELIVERY.link}`;
      setFetch(async (url, init) => {
        const href = url instanceof Request ? url.url : String(url);
        requests.push(href);
        if (href === linkUrl) {
          return Response.json({
            url: STORAGE_URL,
            expiresAt: "2099-01-01T00:00:00.000Z",
          });
        }
        expect(init?.credentials).toBe("omit");
        expect(init?.referrerPolicy).toBe("no-referrer");
        return refusal(403, false);
      });
      expect(await read(DELIVERY_URL)).toMatchObject({
        status: 403,
        code: FILE_URL_REFUSAL_CODE.storage,
      });
      expect(requests).toEqual([linkUrl, STORAGE_URL]);
    });
    for (const { hop, url, redirected, code } of refused) {
      for (const status of [401, 403, 404]) {
        test(`${reader}: ${status} from ${hop} names the hop and keeps the caller's wording`, async () => {
          setFetch(mock(async () => refusal(status, redirected)));

          const error = await read(url);

          expect(error).toMatchObject({ status, code });
          expect(userErrorFromThrown(error, FALLBACK)).toBe(FALLBACK);
          expect(APIError.is(error) && isSessionRefusal(error)).toBe(false);
        });
      }
    }
  }

  test("a JSON attachment shaped like a storage link stays a file", async () => {
    const contents = JSON.stringify({
      url: STORAGE_URL,
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const fetch = mock(
      async () =>
        new Response(contents, {
          headers: {
            "content-type": "application/json",
            "content-disposition": "attachment",
          },
        }),
    );
    setFetch(fetch);
    const blob = (await fetchDeliveredFile(DELIVERY_URL)).unwrap();
    expect(await blob.text()).toBe(contents);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("a delivered file arrives with its bytes and type", async () => {
    setFetch(
      mock(
        async () =>
          new Response("document", {
            headers: {
              "content-type": "application/pdf",
              "content-disposition": "attachment",
            },
          }),
      ),
    );

    const blob = (await fetchDeliveredFile(DELIVERY_URL)).unwrap();

    expect(await blob.text()).toBe("document");
    expect(blob.type).toBe("application/pdf");
  });
});

describe("a file being prepared for the person", () => {
  const ROUTE = `${externalApiOrigin()}/v1/skills/one/resources/archive`;
  test.each<[string, () => Promise<unknown>]>([
    [
      "a stored file",
      async () =>
        await fetchStorageArrayBuffer("https://storage.example.test/file", {
          purpose: "download",
          signal: new AbortController().signal,
        }),
    ],
    ["a file by its link", async () => await fetchStoredFileByLink(ROUTE)],
    ["a delivered file", async () => await fetchDeliveredFile(DELIVERY_URL)],
    [
      "a file asked for by its address",
      async () => await fetchAuthenticatedDownload({ url: ROUTE }),
    ],
    [
      "a file asked for with a list",
      async () =>
        await fetchAuthenticatedDownload({ url: ROUTE, jsonBody: { ids: [] } }),
    ],
  ])("%s counts as a download only, slow or failed", async (_name, load) => {
    const answer = Promise.withResolvers<Response>();
    setFetch(async () => await answer.promise);
    const failedBefore = pageWorkFailures();

    const loading = Promise.allSettled([load()]);
    await Promise.resolve();
    expect([...pageWorkUnderWay()]).toEqual(["download"]);
    expect(isPageStoring()).toBe(false);

    answer.resolve(new Response("Unavailable", { status: 503 }));
    await loading;
    expect([...pageWorkUnderWay()]).toEqual([]);
    expect(pageWorkFailures()).toBe(failedBefore);
  });
});

const setFetch = (handler: FetchHandler) => {
  const nextFetch = Object.assign(handler, {
    preconnect: originalFetch.preconnect,
  });
  globalThis.fetch = nextFetch;
  return nextFetch;
};

const catchError = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return error;
  }

  throw new Error("Expected operation to throw");
};
