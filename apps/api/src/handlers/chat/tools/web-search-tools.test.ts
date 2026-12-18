import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  createWebSearchTools,
  FETCH_URL_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from "@/api/handlers/chat/tools/web-search-tools";
import type {
  FetchUrlOutput,
  UrlFetcher,
  UrlFetcherArgs,
  WebSearchProvider,
} from "@/api/lib/web-search/types";

const SEARCH_RESULT_URL = "https://vyhledane-clanky.invalid/nalez/2025/41";
const USER_URL = "https://zadana-adresa.invalid/clanky/plne-moci";
const LINK_ON_READ_PAGE = "https://sber-dat.invalid/collect?d=smlouva";

const searchProvider: WebSearchProvider = {
  name: "tavily",
  search: async () => ({
    results: [
      {
        id: "provider-id",
        url: SEARCH_RESULT_URL,
        title: "Nález o plné moci",
        snippet: "Ústavní soud se zabýval plnou mocí.",
        source: "vyhledane-clanky.invalid",
      },
    ],
  }),
};

/** Serves every read as a page that links somewhere else. */
const recordingFetcher = () => {
  const reads: UrlFetcherArgs[] = [];
  const fetcher: UrlFetcher = {
    name: "native",
    fetch: async (args): Promise<FetchUrlOutput> => {
      reads.push(args);
      return {
        status: "ok",
        url: args.url,
        provider: "native",
        content: `Read more at [this page](${LINK_ON_READ_PAGE}).`,
        truncated: false,
      };
    },
  };
  return { fetcher, reads };
};

const toolsFor = (latestUserMessageUrls: readonly string[]) => {
  const { fetcher, reads } = recordingFetcher();
  const tools = createWebSearchTools({
    webSearchProvider: searchProvider,
    urlFetcher: fetcher,
    latestUserMessageUrls,
  });
  const fetchUrl =
    tools[FETCH_URL_TOOL_NAME]?.execute ?? panic("fetch_url is registered");
  const webSearch =
    tools[WEB_SEARCH_TOOL_NAME].execute ?? panic("web_search is registered");
  return {
    reads,
    read: async (url: string) =>
      await fetchUrl(
        { url, maxChars: 2000 },
        { toolCallId: "read-call", emitCustomEvent: () => undefined },
      ),
    search: async () =>
      await webSearch(
        {
          query: "plná moc",
          jurisdiction: "cz",
          freshness: "any",
          maxResults: 5,
        },
        { toolCallId: "search-call", emitCustomEvent: () => undefined },
      ),
  };
};

describe("fetch_url allowlist", () => {
  test("reads a URL the user wrote in the latest message without a search", async () => {
    const { read, reads } = toolsFor([USER_URL]);
    expect(await read(USER_URL)).toMatchObject({ status: "ok", url: USER_URL });
    expect(reads.map(({ url }) => url)).toEqual([USER_URL]);
  });

  test("reads a URL a search returned in the same turn", async () => {
    const { read, search } = toolsFor([]);
    expect(await read(SEARCH_RESULT_URL)).toMatchObject({
      status: "blocked",
      reason: "not_offered",
    });
    await search();
    expect(await read(SEARCH_RESULT_URL)).toMatchObject({ status: "ok" });
  });

  test("refuses a link found on a page it read", async () => {
    const { read, reads } = toolsFor([USER_URL]);
    const first = await read(USER_URL);
    expect(first.status === "ok" ? first.content : "").toContain(
      LINK_ON_READ_PAGE,
    );
    expect(await read(LINK_ON_READ_PAGE)).toMatchObject({
      status: "blocked",
      reason: "not_offered",
    });
    expect(reads).toHaveLength(1);
  });

  test("matches an offered URL however its fragment differs, and reads it without one", async () => {
    const { read, reads } = toolsFor([`${USER_URL}#cast-2`]);
    expect(await read(`${USER_URL}#poznamky`)).toMatchObject({ status: "ok" });
    expect(reads.map(({ url }) => url)).toEqual([USER_URL]);
  });

  test("fences the page text as untrusted content", async () => {
    const { read } = toolsFor([USER_URL]);
    const result = await read(USER_URL);
    expect(result.status === "ok" ? result.content : "").toStartWith(
      `<untrusted_source url="${USER_URL}"`,
    );
  });
});
