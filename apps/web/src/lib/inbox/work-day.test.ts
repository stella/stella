import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import { INBOX_LIST } from "@stll/api-contract/inbox";
import { SIGNAL_VIEW } from "@stll/api-contract/signals";

import { inboxCountOptions, inboxPageOptions } from "@/lib/inbox/queries";
import type { ViewLayout } from "@/lib/types";
import { entityViewRowsOptions } from "@/lib/workspaces/queries/entity-views";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const caller = { organizationId: "organization-1", userId: "member" };
const layout = {
  version: 1,
  type: "table",
  filters: [],
  sorts: [],
  hiddenProperties: [],
  calculations: [],
  columnOrder: [],
  columnPinning: [],
} as const satisfies ViewLayout;

// Without a day the API judges due work on the organization's own.
test("the badge and the work rows leave the day to the API", async () => {
  const days = new Map<string, unknown>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname, searchParams } = new URL(request.url);
      const body =
        request.method === "POST"
          ? v.parse(v.looseObject({}), await request.json())
          : Object.fromEntries(searchParams);
      days.set(pathname, body["asOf"]);
      return Response.json({
        needsYou: 2,
        later: 1,
        withOthers: 3,
        items: [],
        nextCursor: null,
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient();
  const counts = await client.query(
    inboxCountOptions(caller.organizationId, caller.userId),
  );
  expect(counts.needsYou).toBe(2);
  await client.infiniteQuery(
    inboxPageOptions(
      caller.organizationId,
      caller.userId,
      INBOX_LIST.NEEDS_YOU,
    ),
  );
  await client.infiniteQuery(
    entityViewRowsOptions({
      ...caller,
      scope: { type: "organization" },
      layout,
      inboxView: SIGNAL_VIEW.OPEN,
    }),
  );
  expect([...days]).toEqual([
    ["/v1/inbox/count", undefined],
    ["/v1/inbox", undefined],
    ["/v1/entity-views/query-window", undefined],
  ]);
});
