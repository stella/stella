import { afterEach, expect, test } from "bun:test";

import { PublisherPageError } from "@stll/case-law-adapters/publisher-page";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";

import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

import { probeUkFclRemoval } from "./uk-fcl-removal";

const testFetchState = createTestFetch();
const JUDGMENT =
  '<?xml version="1.0" encoding="UTF-8"?><akomaNtoso xmlns="http://docs.oasis-open.org/legaldocml/ns/akn/3.0"><judgment/></akomaNtoso>';

afterEach(() => {
  testFetchState.restore();
});

for (const status of [200, 204, 401, 403, 404, 410, 451] as const) {
  test(`document recheck classifies HTTP ${status}`, async () => {
    const urls: string[] = [];
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        urls.push(input instanceof Request ? input.url : input.toString());
        const body = status === 200 ? JUDGMENT : "synthetic response";
        return new Response(status === 204 ? null : body, { status });
      }),
    );
    const outcome = (
      await probeUkFclRemoval("ewhc/kb/2026/1", new AbortController().signal)
    ).unwrap();
    expect(urls).toEqual([
      "https://caselaw.nationalarchives.gov.uk/ewhc/kb/2026/1/data.xml",
    ]);
    if (status === 404 || status === 410) {
      expect(outcome).toEqual({ type: "absent", evidence: `http-${status}` });
      return;
    }
    if (status === 401 || status === 403 || status === 451) {
      expect(outcome).toMatchObject({
        type: "refused",
        status,
        scope: "document",
      });
      return;
    }
    expect(outcome.type).toBe(status === 200 ? "present" : "unavailable");
  });
}

test.each([
  {
    label: "a challenge mislabeled as XML",
    body: '<html><script src="/_Incapsula_Resource"></script></html>',
    headers: new Headers({ "Content-Type": "application/xml" }),
  },
  {
    label: "a refusal header on an empty body",
    body: null,
    headers: new Headers({ "CF-Mitigated": "challenge" }),
  },
  {
    label: "Retry-After without a document",
    body: "",
    headers: new Headers({ "Retry-After": "30" }),
  },
])(
  "pauses the sweep after one request for $label",
  async ({ body, headers }) => {
    let requests = 0;
    testFetchState.set(
      asFetchMock(async () => {
        requests++;
        return new Response(body, { headers });
      }),
    );

    const observed = await probeUkFclRemoval(
      "uksc/2024/1",
      new AbortController().signal,
    );

    expect(observed.isErr() && observed.error).toBeInstanceOf(
      PublisherPageError,
    );
    expect(observed.isErr() && observed.error.stopKind).toBe(
      INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    );
    expect(requests).toBe(1);
  },
);

test("a document with Retry-After still confirms presence", async () => {
  let requests = 0;
  testFetchState.set(
    asFetchMock(async () => {
      requests++;
      return new Response(JUDGMENT, { headers: { "Retry-After": "30" } });
    }),
  );

  expect(
    (
      await probeUkFclRemoval("uksc/2024/1", new AbortController().signal)
    ).unwrap(),
  ).toEqual({ type: "present", value: null });
  expect(requests).toBe(1);
});

test("a successful maintenance page does not determine document presence", async () => {
  let requests = 0;
  testFetchState.set(
    asFetchMock(async () => {
      requests++;
      return new Response("<html><h1>Service unavailable</h1></html>", {
        headers: { "Content-Type": "application/xml" },
      });
    }),
  );

  expect(
    (
      await probeUkFclRemoval("uksc/2024/1", new AbortController().signal)
    ).unwrap(),
  ).toEqual({ type: "unavailable", cause: { kind: "status", status: 200 } });
  expect(requests).toBe(1);
});

test("an invalid publisher identity performs no request", async () => {
  let calls = 0;
  testFetchState.set(
    asFetchMock(async () => {
      calls++;
      return new Response("fixture");
    }),
  );
  expect(
    (
      await probeUkFclRemoval("../document", new AbortController().signal)
    ).unwrap().type,
  ).toBe("unprobeable");
  expect(calls).toBe(0);
});

for (const response of [
  { status: 429, headers: { "Retry-After": "7200" }, body: "rate limit" },
  {
    status: 302,
    headers: { Location: "/rate-limit", "Retry-After": "7200" },
    body: "",
  },
  {
    status: 200,
    headers: { "Content-Type": "text/html" },
    body: "<h1>Too many requests</h1>",
  },
]) {
  test(`publisher rate-limit response ${response.status} stops the source after one request`, async () => {
    let requests = 0;
    testFetchState.set(
      asFetchMock(async () => {
        requests++;
        return new Response(response.body, response);
      }),
    );
    const observed = await probeUkFclRemoval(
      "uksc/2024/1",
      new AbortController().signal,
    );
    expect(observed.isErr()).toBe(true);
    if (observed.isErr()) {
      expect(observed.error).toBeInstanceOf(AdapterFetchError);
      if (observed.error instanceof AdapterFetchError) {
        expect(observed.error.stopKind).toBe(
          INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
        );
        if (response.status !== 200) {
          expect(observed.error.retryAfter).toBe("7200");
        }
      }
    }
    expect(requests).toBe(1);
  });
}
