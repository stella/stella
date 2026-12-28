import { LINK_DELIVERY } from "@stll/api-contract/storage-link";

// Bun's own, which a server answers with, whatever DOM a test registers later.
const ServerResponse = globalThis.Response;

type StoredFile = { body: string | ArrayBuffer; contentType: string };

type SentRequest = {
  url: string;
  credentials: RequestCredentials | undefined;
  referrerPolicy: ReferrerPolicy | undefined;
};

/**
 * An API and a storage on other origins, serving one stored file. The API
 * redirects to storage, or answers the link itself on `?delivery=link`. A
 * browser gives the page neither what a redirect ends at, nor what storage
 * answers to a request with the cookie, so both are refused here.
 */
export const serveStoredFile = ({ body, contentType }: StoredFile) => {
  const storage = Bun.serve({
    port: 0,
    fetch: ({ url }) =>
      new URL(url).pathname === "/signed"
        ? new ServerResponse(body, {
            headers: { "content-type": contentType },
          })
        : new ServerResponse(null, { status: 403 }),
  });
  const storageUrl = new URL("/signed", storage.url).href;
  const api = Bun.serve({
    port: 0,
    fetch: ({ url }) =>
      new URL(url).searchParams.get("delivery") === LINK_DELIVERY.link
        ? ServerResponse.json({
            url: storageUrl,
            expiresAt: "2030-01-01T00:00:00.000Z",
          })
        : new ServerResponse(null, {
            status: 302,
            headers: { Location: new URL("/redirected", storage.url).href },
          }),
  });
  const requests: SentRequest[] = [];
  /** Stands for the page's `fetch`; the API's own address is not listening. */
  const answer = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push({
      url,
      credentials: init?.credentials,
      referrerPolicy: init?.referrerPolicy,
    });
    // The rest of `init` may belong to the DOM a test registered.
    const sent = { redirect: init?.redirect ?? "follow" } as const;
    if (url !== storageUrl) {
      const { pathname, search } = new URL(url);
      return await Bun.fetch(new URL(`${pathname}${search}`, api.url), sent);
    }
    return init?.credentials === "omit"
      ? await Bun.fetch(url, sent)
      : await Promise.reject(new TypeError("Failed to fetch"));
  };
  return {
    answer,
    requests,
    storageRequest: {
      url: storageUrl,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    } satisfies SentRequest,
    [Symbol.asyncDispose]: async () => {
      await Promise.all([api.stop(true), storage.stop(true)]);
    },
  };
};
