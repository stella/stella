import { createServerEntry } from "@tanstack/react-start/server";
import {
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  jest,
  setSystemTime,
  test,
} from "bun:test";

import { createApiClient } from "@stll/api-client";
import { ORIGIN_VERIFY_HEADER } from "@stll/api-contract/edge-headers";
import {
  openReaderAddress,
  READER_SEAL_HEADER,
} from "@stll/api-contract/reader-address-seal";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import type { WebRoutes } from "@/generated/api-routes.gen";
import { pageReaderHeadersOf } from "@/lib/account/page-reader.server";
import { ssrApiHeaders } from "@/lib/account/ssr-api-headers";
import { webApiClientOptions } from "@/lib/api";
import { unwrapPublicLawResponse } from "@/lib/public-law-api";
import { createSsrErrorReporter } from "@/ssr-error-reporter";
import { withTestServerIsomorphicHalf } from "@/testing/isomorphic-half";

// A page request whose loader reads twice from an in-process API that refuses.

const SECRET = "origin-value-0123456789abcdef0123456789";
const READER = "203.0.113.7";
const INCOMING = "a-seal-the-request-brought-along";

// Opens the process-wide log window on a fake clock, so the pages below only
// add to it and leave no timer behind.
beforeAll(() => {
  jest.useFakeTimers();
  pageReaderHeadersOf(
    new Request("https://stella.test/law", {
      headers: { [ORIGIN_VERIFY_HEADER]: SECRET },
    }),
  );
  restoreRealTimers({ advanceMs: 0 });
});

const NOW = Date.UTC(2026, 11, 30, 12);
beforeEach(() => {
  setSystemTime(NOW);
});
afterEach(() => {
  setSystemTime();
});

const openedReader = (seal: string | null) =>
  openReaderAddress({
    nowMs: NOW,
    seal,
    secrets: [SECRET],
  });

const servePage = async (pageHeaders: Record<string, string>) => {
  const received: Headers[] = [];
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: ({ headers }) => {
      received.push(headers);
      return Response.json({ message: "Too many requests" }, { status: 429 });
    },
  });
  const reports: string[] = [];
  const report = createSsrErrorReporter({
    captureError: (error) => {
      reports.push(Bun.inspect(error, { depth: 20 }), JSON.stringify(error));
    },
    writeDiagnostic: (line) => {
      reports.push(line);
    },
  });
  const entry = createServerEntry({
    fetch: async () =>
      await withTestServerIsomorphicHalf(async () => {
        const { law } = createApiClient<WebRoutes>(
          `http://127.0.0.1:${String(upstream.port)}`,
          webApiClientOptions,
        ).v1;
        for (let read = 0; read < 2; read += 1) {
          await law.statutes.resolve
            .post({ works: [] })
            .then((answer) =>
              unwrapPublicLawResponse(answer, "resolvePublicStatutes"),
            )
            .catch((error: unknown) => {
              report(error, []);
            });
        }
        return Response.json(ssrApiHeaders());
      }),
  });
  const page = await entry.fetch(
    new Request("https://stella.test/law/cze/statutes/fixture", {
      headers: pageHeaders,
    }),
    {},
  );
  const authHeaders = await page.text();
  await upstream.stop(true);
  return { authHeaders, received, reports };
};

test("every API read of a page names its reader, and nothing else does", async () => {
  const { authHeaders, received, reports } = await servePage({
    [ORIGIN_VERIFY_HEADER]: SECRET,
    [READER_SEAL_HEADER]: INCOMING,
    "cloudfront-viewer-address": `${READER}:443`,
    "x-forwarded-for": `198.51.100.1, ${READER}, 192.0.2.10`,
  });

  const seals = received.map((headers) => headers.get(READER_SEAL_HEADER));
  expect(seals.map(openedReader)).toEqual([READER, READER]);
  expect(new Set(seals).size).toBe(2);
  for (const headers of received) {
    expect(headers.has(ORIGIN_VERIFY_HEADER)).toBe(false);
    expect(headers.has("x-forwarded-for")).toBe(false);
    expect(headers.has("cloudfront-viewer-address")).toBe(false);
  }

  expect(authHeaders).toBe("{}");
  expect(reports.length).toBeGreaterThan(0);
  for (const secret of [SECRET, READER, INCOMING, ...seals]) {
    expect(reports.join("\n")).not.toContain(secret ?? "missing seal");
  }
});

test("a page that did not come through the edge names nobody", async () => {
  const { received } = await servePage({
    [READER_SEAL_HEADER]: INCOMING,
    "cloudfront-viewer-address": `${READER}:443`,
    "x-forwarded-for": `${READER}, 192.0.2.10`,
  });
  expect(received.map((headers) => headers.get(READER_SEAL_HEADER))).toEqual([
    null,
    null,
  ]);
});
