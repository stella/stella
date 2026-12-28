import { Result } from "better-result";
import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";

import { createExaReader, createExaSearch } from "./exa";
import { FETCH_URL_STATUS, WebSearchProviderError } from "./types";

type Transport = typeof safeOutboundFetchBytes;
type Options = Parameters<Transport>[0];
const recorded = (payload: unknown, status = 200, receipt = true) =>
  Result.ok({
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(receipt ? { "x-exa-processing-region": "eu" } : {}),
    body: new TextEncoder().encode(JSON.stringify(payload)).buffer,
  });

const sampleKey = "firm-fixture";
const signal = new AbortController().signal;
const query = {
  query: "contract",
  permit: grantThirdPartyOutboundPermit(),
  jurisdiction: "eu",
  freshness: "week",
  maxResults: 2,
  signal,
} as const;
// A literal public IP exercises the address policy without asking a DNS server.
const url = "https://93.184.216.34/record";
const read = {
  url,
  signal,
  maxChars: 4,
  permit: grantThirdPartyOutboundPermit(),
};
const eu = { region: "eu", apiKey: sampleKey } as const;

// Protocol examples from https://exa.ai/docs/reference/search and
// https://exa.ai/docs/reference/get-contents with synthetic document text.
const searchFixture = {
  requestId: "example",
  results: [
    {
      title: "Terms",
      url: "https://eur-lex.europa.eu/terms",
      publishedDate: "2026-01-02",
      highlights: ["First", "Second"],
    },
    { title: "Local", url: "http://localhost/page", highlights: ["Ignored"] },
  ],
};
const pageFixture = {
  results: [{ url, title: "Terms", text: "Terms apply." }],
  statuses: [{ id: url, status: "success", source: "cached" }],
};

test.each(["eu", "standard"] as const)(
  "Exa %s uses the chosen address for both jobs",
  async (region) => {
    const origin =
      region === "eu" ? "https://api.eu.exa.ai" : "https://api.exa.ai";
    const calls: Options[] = [];
    const transport: Transport = async (options) => {
      calls.push(options);
      return recorded(
        String(options.url).endsWith("/search") ? searchFixture : pageFixture,
        200,
        region === "eu",
      );
    };
    const credential = { region, apiKey: sampleKey };
    const found = await createExaSearch(credential, transport).search(query);
    expect(found.results).toEqual([
      {
        id: "exa-0",
        url: "https://eur-lex.europa.eu/terms",
        source: "eur-lex.europa.eu",
        title: "Terms",
        snippet: "First Second",
        publishedAt: "2026-01-02",
      },
    ]);
    expect(
      await createExaReader(credential, transport).fetch(read),
    ).toMatchObject({
      status: "ok",
      url,
      content: "Term",
      truncated: true,
      provider: "exa",
    });
    expect(calls.map((call) => call.url)).toEqual([
      `${origin}/search`,
      `${origin}/contents`,
    ]);
    for (const call of calls) {
      expect(new Headers(call.headers).get("x-api-key")).toBe(sampleKey);
      expect(call.redirect).toBe("error");
      expect(call.method).toBe("POST");
      expect(call.maxBytes).toBe(2 * 1024 * 1024);
      expect(call.timeout).toEqual({ type: "headers", ms: 10_000 });
    }
    const bodies = calls.map(({ body }): unknown =>
      typeof body === "string" ? JSON.parse(body) : undefined,
    );
    expect(bodies[0]).toMatchObject({
      includeDomains: expect.arrayContaining(["europa.eu"]),
      numResults: 2,
      startPublishedDate: expect.any(String),
    });
    expect(bodies[1]).toEqual({
      urls: [url],
      text: true,
    });
  },
);

test.each([403, 429, 503, 302, 200])(
  "EU request ends at its own endpoint on HTTP %i without an EU receipt",
  async (status) => {
    const seen: string[] = [];
    const transport: Transport = async (options) => {
      seen.push(String(options.url));
      return recorded(searchFixture, status, false);
    };
    const error = await rejectionOf(
      createExaSearch(eu, transport).search(query),
    );
    expect(WebSearchProviderError.is(error)).toBe(true);
    expect(error).toMatchObject({ status: status === 200 ? 502 : status });
    expect(seen).toEqual(["https://api.eu.exa.ai/search"]);
  },
);

test("refused addresses never reach the reader", async () => {
  let count = 0;
  const transport: Transport = async () => {
    count++;
    return recorded(pageFixture);
  };
  for (const address of [
    "http://example.org/",
    "https://127.0.0.1/",
    "https://[::1]/",
    "https://user:pass@localhost/",
  ]) {
    expect(
      (await createExaReader(eu, transport).fetch({ ...read, url: address }))
        .status,
    ).toBe(FETCH_URL_STATUS.blocked);
  }
  expect(count).toBe(0);
});

test("contents respects a failed per-page status even when a result has text", async () => {
  const transport: Transport = async () =>
    recorded({
      ...pageFixture,
      statuses: [{ id: url, status: "error" }],
    });
  expect((await createExaReader(eu, transport).fetch(read)).status).toBe(
    FETCH_URL_STATUS.unreadable,
  );
});

test("an oversized answer is refused", async () => {
  const transport: Transport = async () =>
    recorded({ results: [{ url, text: "x".repeat(2 * 1024 * 1024) }] });
  expect(
    await rejectionOf(createExaSearch(eu, transport).search(query)),
  ).toMatchObject({
    status: 502,
  });
});

test("the reader reports a transport timeout without a second attempt", async () => {
  let attempts = 0;
  const transport: Transport = async () => {
    attempts++;
    return Result.err(
      new SafeOutboundFetchError({ message: "Request timed out" }),
    );
  };
  expect((await createExaReader(eu, transport).fetch(read)).status).toBe(
    FETCH_URL_STATUS.timeout,
  );
  expect(attempts).toBe(1);
});

test("the reader never attributes a different result to the requested document", async () => {
  const transport: Transport = async () =>
    recorded({
      ...pageFixture,
      results: [{ url: `${url}/other`, text: "Other page" }],
    });
  const response = await createExaReader(eu, transport).fetch(read);
  expect(response.status).toBe(FETCH_URL_STATUS.unreadable);
  expect(response).not.toHaveProperty("content");
});
