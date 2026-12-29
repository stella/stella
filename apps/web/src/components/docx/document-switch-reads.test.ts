import { CancelledError, QueryClient } from "@tanstack/react-query";
import { expect, spyOn, test } from "bun:test";

import { DOCX_SUGGESTIONS_PAGE_SIZE_MAX } from "@stll/api-contract";
import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";

import { sharepointAccessOptions } from "@/features/sharepoint/sharepoint-queries";
import {
  claimPage,
  sendPageMove,
  setPageHost,
} from "@/lib/account/page-document";
import { testPageHost } from "@/lib/account/page-document.test-fixtures";
import { shouldRetryAPIRequest } from "@/lib/errors/api";
import { docxSuggestionsOptions } from "@/lib/workspaces/queries/docx-suggestions";

const viewer = { organizationId: "first", userId: "member" };
const target = { workspaceId: "matter", entityId: "document" };
const refusal = (code: string) =>
  Response.json(
    { code, message: "Refused" },
    {
      status: 412,
      headers: { [SESSION_REFUSED_HEADER]: SESSION_REFUSED_FOR_PAGE },
    },
  );

for (const connectionFirst of [true, false]) {
  const first = connectionFirst ? "connection" : "suggestions";
  test(`switching organizations cancels late document reads, ${first} first`, async () => {
    setPageHost(testPageHost());
    claimPage(viewer);
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: shouldRetryAPIRequest, retryDelay: 0 },
      },
    });
    const connection = Promise.withResolvers<Response>();
    const suggestions = Promise.withResolvers<Response>();
    const bothStarted = Promise.withResolvers<undefined>();
    const requests: string[] = [];
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (...[input]: Parameters<typeof globalThis.fetch>) => {
          const url = new URL(input instanceof Request ? input.url : input);
          requests.push(url.pathname);
          if (requests.length === 2) {
            bothStarted.resolve(undefined);
          }
          return await (
            url.pathname.endsWith("/connection") ? connection : suggestions
          ).promise;
        },
        { preconnect: () => undefined },
      ),
    );
    try {
      const reads = {
        connection: Promise.allSettled([
          client.query(sharepointAccessOptions(viewer)),
        ]),
        suggestions: Promise.allSettled([
          client.query(docxSuggestionsOptions(target)),
        ]),
      };
      await bothStarted.promise;
      await sendPageMove(async () => Response.json({}));
      const second = first === "connection" ? "suggestions" : "connection";
      for (const name of [first, second] as const) {
        ({ connection, suggestions })[name].resolve(
          refusal(PAGE_MEMBER_CHANGED_CODE),
        );
        expect(await reads[name]).toEqual([
          { status: "rejected", reason: expect.any(CancelledError) },
        ]);
      }
      await Promise.allSettled([
        client.query(sharepointAccessOptions(viewer)),
        client.query(docxSuggestionsOptions(target)),
      ]);
      expect(requests).toHaveLength(2);
    } finally {
      fetch.mockRestore();
      client.clear();
      setPageHost(null);
    }
  });
}

for (const status of [412, 503]) {
  test(`an unrelated ${status} still reaches the suggestions panel while leaving`, async () => {
    setPageHost(testPageHost());
    claimPage(viewer);
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: shouldRetryAPIRequest, retryDelay: 0 },
      },
    });
    const started = Promise.withResolvers<undefined>();
    const pending = Promise.withResolvers<Response>();
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          started.resolve(undefined);
          return await pending.promise;
        },
        { preconnect: () => undefined },
      ),
    );
    try {
      const read = Promise.allSettled([
        client.query(docxSuggestionsOptions(target)),
      ]);
      await started.promise;
      await sendPageMove(async () => Response.json({}));
      pending.resolve(
        Response.json(
          { code: "different_failure", message: "Other failure" },
          { status },
        ),
      );
      expect(await read).toMatchObject([
        { status: "rejected", reason: { status } },
      ]);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockRestore();
      client.clear();
      setPageHost(null);
    }
  });
}

for (const [name, retry, attempts] of [
  ["disabled", false, 1],
  ["number", 1, 2],
  ["predicate", (count: number) => count < 2, 3],
  ["unset", undefined, 1],
] as const) {
  test(`an optional read respects the client's retry policy: ${name}`, async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { ...(retry === undefined ? {} : { retry }), retryDelay: 0 },
      },
    });
    let requests = 0;
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          requests += 1;
          return Response.json(
            { code: "busy", message: "Busy" },
            { status: 503 },
          );
        },
        { preconnect: () => undefined },
      ),
    );
    try {
      for (const source of ["connection", "suggestions"]) {
        requests = 0;
        const read =
          source === "connection"
            ? client.query(sharepointAccessOptions(viewer))
            : client.query(docxSuggestionsOptions(target));
        expect(await Promise.allSettled([read])).toMatchObject([
          { status: "rejected", reason: { status: 503 } },
        ]);
        expect(requests).toBe(attempts);
      }
    } finally {
      fetch.mockRestore();
      client.clear();
    }
  });
}

test("a late page refusal supersedes an earlier failure of the same fetch", async () => {
  setPageHost(testPageHost());
  claimPage(viewer);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: 2, retryDelay: 0 } },
  });
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        await sendPageMove(async () => Response.json({}));
        return refusal(PAGE_MEMBER_CHANGED_CODE);
      },
      { preconnect: () => undefined },
    ),
  );
  fetch.mockResolvedValueOnce(
    Response.json({ message: "Busy" }, { status: 503 }),
  );
  try {
    expect(
      await Promise.allSettled([client.query(sharepointAccessOptions(viewer))]),
    ).toEqual([{ status: "rejected", reason: expect.any(CancelledError) }]);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
    client.clear();
    setPageHost(null);
  }
});
test("a successful suggestion page clears a prior failure before departure", async () => {
  setPageHost(testPageHost());
  claimPage(viewer);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: 1, retryDelay: 0 } },
  });
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        await sendPageMove(async () => Response.json({}));
        return Response.json({
          items: [],
          limit: DOCX_SUGGESTIONS_PAGE_SIZE_MAX,
          nextCursor: "last",
        });
      },
      { preconnect: () => undefined },
    ),
  );
  fetch.mockResolvedValueOnce(
    Response.json({ message: "Busy" }, { status: 503 }),
  );
  try {
    expect(
      await Promise.allSettled([client.query(docxSuggestionsOptions(target))]),
    ).toEqual([{ status: "rejected", reason: expect.any(CancelledError) }]);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
    client.clear();
    setPageHost(null);
  }
});
