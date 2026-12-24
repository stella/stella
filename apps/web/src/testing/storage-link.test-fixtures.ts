import { LINK_DELIVERY } from "@stll/api-contract/storage-link";

const STORAGE_URL = "https://storage.example/file?signature=fixture";

type SentRequest = { url: string; credentials: RequestCredentials };

/**
 * What a browser gives a page whose API and storage are on other origins: the
 * API answers a stored file with a redirect, which a script's request cannot
 * follow, or with the link itself on `?delivery=link`.
 */
export const fetchStoredFile = (file: () => Response) => {
  const requests: SentRequest[] = [];
  const answer = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    // A browser's default, which sends no cookie to another origin.
    const credentials = init?.credentials ?? "same-origin";
    requests.push({ url, credentials });
    if (url === STORAGE_URL) {
      return credentials === "same-origin" || credentials === "omit"
        ? file()
        : await Promise.reject(new TypeError("Failed to fetch"));
    }
    return new URL(url).searchParams.get("delivery") === LINK_DELIVERY.link
      ? Response.json({
          url: STORAGE_URL,
          expiresAt: "2030-01-01T00:00:00.000Z",
        })
      : await Promise.reject(new TypeError("Failed to fetch"));
  };
  return { answer, requests, storageUrl: STORAGE_URL };
};
