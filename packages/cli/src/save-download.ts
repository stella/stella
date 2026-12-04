// `--save <path>` (`-o`) on a generated capability command: a capability that
// answers with a short-lived `downloadUrl` (an export, a rendered document)
// hands the URL over instead of the bytes, so the CLI fetches it and writes
// the file where the caller asked. The server's JSON answer is still printed;
// the file is the extra step a person would otherwise do by hand.

import { Result } from "better-result";
import { writeFile } from "node:fs/promises";

/** How long one download may take before the save gives up. */
const DOWNLOAD_TIMEOUT_MS = 120_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readDownloadUrls = (payload: unknown): string[] => {
  if (!isRecord(payload)) {
    return [];
  }
  const direct = payload["downloadUrl"];
  if (typeof direct === "string") {
    return [direct];
  }
  if (Array.isArray(payload["results"])) {
    return payload["results"].flatMap(readDownloadUrls);
  }
  const file = payload["file"];
  return readDownloadUrls(
    isRecord(file) ? file["download"] : payload["download"],
  );
};

export const readDownloadUrl = (payload: unknown): string | undefined => {
  const links = readDownloadUrls(payload);
  return links.length === 1 ? links.at(0) : undefined;
};

/** Why a download was not saved: a command with no link, the fetch, or the write. */
export type SaveDownloadFailure = {
  kind: "download" | "usage" | "write";
  message: string;
};

export type SaveDownloadOptions = {
  fetcher?: (url: URL) => Promise<Response>;
  path: string;
  payload: unknown;
  write?: (path: string, bytes: Uint8Array) => Promise<void>;
};

/**
 * The fetcher for a download a stella server issued. Its own account export
 * route answers only to the caller's token, so that token goes to that route
 * on that origin and nowhere else; every other link is fetched as given.
 */
export const serverDownloadFetcher =
  (serverUrl: string, token: string) =>
  async (url: URL): Promise<Response> => {
    const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    if (
      url.origin === new URL(serverUrl).origin &&
      /^\/v1\/me\/data-exports\/[^/]+\/download$/u.test(url.pathname)
    ) {
      return await fetch(url, {
        signal,
        redirect: "manual",
        headers: { Authorization: `Bearer ${token}` },
      });
    }
    return await fetch(url, { signal });
  };

/** Fetch the result's download and write it to `path`; the byte count saved. */
export const saveDownload = async ({
  fetcher = async (url) =>
    await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }),
  path,
  payload,
  write = writeFile,
}: SaveDownloadOptions): Promise<Result<number, SaveDownloadFailure>> => {
  const urls = readDownloadUrls(payload);
  if (urls.length > 1) {
    return Result.err({
      kind: "usage",
      message:
        "--save takes one file. Select one result or use the URLs in the command output.",
    });
  }
  const url = urls.at(0);
  if (url === undefined) {
    return Result.err({
      kind: "usage",
      message:
        "--save needs a command whose result has a downloadUrl; this one returned none",
    });
  }
  const parsed = Result.try(() => new URL(url));
  if (
    Result.isError(parsed) ||
    (parsed.value.protocol !== "https:" && parsed.value.protocol !== "http:")
  ) {
    return Result.err({
      kind: "download",
      message: "The result's downloadUrl is not an http(s) URL",
    });
  }
  const response = await Result.tryPromise(
    async () => await fetcher(parsed.value),
  );
  if (Result.isError(response)) {
    return Result.err({
      kind: "download",
      message: `The download failed: ${response.error.message}`,
    });
  }
  if (!response.value.ok) {
    return Result.err({
      kind: "download",
      message: `The download failed with HTTP ${String(response.value.status)}; run the command again for a fresh link`,
    });
  }
  // The body can still fail after the headers arrived (a dropped connection,
  // the deadline); that is a failed download, and nothing is written.
  const body = await Result.tryPromise(
    async () => new Uint8Array(await response.value.arrayBuffer()),
  );
  if (Result.isError(body)) {
    return Result.err({
      kind: "download",
      message: `The download failed: ${body.error.message}`,
    });
  }
  const bytes = body.value;
  const written = await Result.tryPromise(async () => {
    await write(path, bytes);
  });
  if (Result.isError(written)) {
    return Result.err({
      kind: "write",
      message: `Could not write ${path}: ${written.error.message}`,
    });
  }
  return Result.ok(bytes.byteLength);
};
