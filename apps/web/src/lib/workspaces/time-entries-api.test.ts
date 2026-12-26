import { afterAll, beforeEach, expect, mock, test } from "bun:test";

import type { ExactRequestBody } from "@stll/api-client";

import { APIError } from "@/lib/errors/api";

import {
  createTimeEntry,
  type CreateTimeEntryBody,
  decideTimeSuggestion,
  deleteTimeEntry,
  fetchTimeEntries,
  fetchTimeEntrySummary,
  updateTimeEntry,
} from "./time-entries-api";

const replayRequest = (key: string) => ({
  headers: { "Idempotency-Key": key },
});

const originalFetch = globalThis.fetch;
const requests: { body: unknown; method: string }[] = [];
let responses: unknown[] = [];
const transportRequests: { url: string; method: string; headers: Headers }[] =
  [];

beforeEach(() => {
  requests.length = 0;
  transportRequests.length = 0;
  responses = [
    { id: "entry-1" },
    { id: "entry-1" },
    {
      fingerprint: "suggestion-1",
      status: "dismissed",
      timeEntryId: null,
    },
  ];
  globalThis.fetch = Object.assign(
    mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
      transportRequests.push({
        url: _input instanceof Request ? _input.url : String(_input),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
      });
      requests.push({
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        method: init?.method ?? "GET",
      });
      return new Response(JSON.stringify(responses.shift()), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    }),
    { preconnect: originalFetch.preconnect },
  );
});

test.each([
  [
    "list",
    async () => fetchTimeEntries({ query: {}, workspaceId: "workspace-1" }),
  ],
  [
    "summary",
    async () =>
      fetchTimeEntrySummary({
        query: { dateFrom: "2026-10-01", dateTo: "2026-10-31" },
        workspaceId: "workspace-1",
      }),
  ],
  [
    "create",
    async () =>
      createTimeEntry(
        "workspace-1",
        {
          dateWorked: "2026-10-28",
          timezoneId: "Etc/UTC",
          durationMinutes: 30,
          narrative: "Drafted motion",
          billable: true,
        },
        replayRequest("malformed-create"),
      ),
  ],
  [
    "update",
    async () =>
      updateTimeEntry("workspace-1", { id: "entry-1", narrative: "Bad" }),
  ],
] as const)(
  "rejects a malformed %s response as a bad gateway",
  async (_name, call) => {
    responses = [{ malformed: true }];
    try {
      await call();
      throw new Error("Expected malformed response to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(APIError);
      expect(error).toMatchObject({ status: 502 });
    }
  },
);

afterAll(() => {
  globalThis.fetch = originalFetch;
});

test("time-entry mutations send only route-schema fields", async () => {
  await createTimeEntry(
    "workspace-1",
    {
      dateWorked: "2026-10-28",
      timezoneId: "Etc/UTC",
      durationMinutes: 30,
      narrative: "Drafted motion",
      billable: true,
    },
    replayRequest("schema-create"),
  );
  await updateTimeEntry("workspace-1", {
    id: "entry-1",
    narrative: "Revised motion",
  });
  await decideTimeSuggestion(
    "workspace-1",
    {
      fingerprint: "suggestion-1",
      date: "2026-10-28",
      timezoneId: "Etc/UTC",
      decision: { type: "dismiss" },
    },
    replayRequest("schema-decision"),
  );

  expect(requests).toEqual([
    {
      method: "PUT",
      body: {
        dateWorked: "2026-10-28",
        timezoneId: "Etc/UTC",
        durationMinutes: 30,
        narrative: "Drafted motion",
        billable: true,
      },
    },
    {
      method: "PATCH",
      body: { id: "entry-1", narrative: "Revised motion" },
    },
    {
      method: "POST",
      body: {
        fingerprint: "suggestion-1",
        date: "2026-10-28",
        timezoneId: "Etc/UTC",
        decision: { type: "dismiss" },
      },
    },
  ]);
});

// A captured value and a spread must remain forbidden, not just fresh literals.
const cachedCreateBody = {
  dateWorked: "2026-10-29",
  timezoneId: "UTC",
  durationMinutes: 30,
  narrative: "Review documents",
  queryKey: ["time-entries", "matter"],
};
const spreadCreateBody = { ...cachedCreateBody };
true satisfies typeof cachedCreateBody extends ExactRequestBody<
  CreateTimeEntryBody,
  typeof cachedCreateBody
>
  ? false
  : true;
true satisfies typeof spreadCreateBody extends ExactRequestBody<
  CreateTimeEntryBody,
  typeof spreadCreateBody
>
  ? false
  : true;
const createBodyWithClientMetadata = {
  dateWorked: "2026-10-29",
  timezoneId: "UTC",
  durationMinutes: 30,
  narrative: "Review documents",
  optimisticId: "temporary",
};
true satisfies typeof createBodyWithClientMetadata extends ExactRequestBody<
  CreateTimeEntryBody,
  typeof createBodyWithClientMetadata
>
  ? false
  : true;

const cases = [
  {
    name: "create",
    method: "PUT",
    path: "/time-entries/matter",
    response: { id: "entry" },
    body: {
      dateWorked: "2026-10-29",
      timezoneId: "UTC",
      durationMinutes: 30,
      narrative: "Review documents",
      billable: true,
    },
    idempotencyKey: "replay-create",
    send: async () =>
      await createTimeEntry(
        "matter",
        {
          dateWorked: "2026-10-29",
          timezoneId: "UTC",
          durationMinutes: 30,
          narrative: "Review documents",
          billable: true,
        },
        replayRequest("replay-create"),
      ),
  },
  {
    name: "update",
    method: "PATCH",
    path: "/time-entries/matter",
    response: { id: "entry" },
    body: { id: "entry", narrative: "Reviewed" },
    idempotencyKey: null,
    send: async () =>
      await updateTimeEntry("matter", { id: "entry", narrative: "Reviewed" }),
  },
  {
    name: "delete",
    method: "DELETE",
    path: "/time-entries/matter",
    response: { deleted: true },
    body: { id: "entry", expectedUpdatedAt: null, expectedStatus: "draft" },
    idempotencyKey: null,
    send: async () =>
      await deleteTimeEntry("matter", { id: "entry", updatedAt: null }),
  },
  {
    name: "suggestion decision",
    body: {
      fingerprint: "suggestion",
      date: "2026-10-29",
      timezoneId: "UTC",
      decision: { type: "dismiss" },
    },
    method: "POST",
    path: "/time-entries/matter/suggestions/decisions",
    response: {
      fingerprint: "suggestion",
      status: "dismissed",
      timeEntryId: null,
    },
    idempotencyKey: "replay-decision",
    send: async () =>
      await decideTimeSuggestion(
        "matter",
        {
          fingerprint: "suggestion",
          date: "2026-10-29",
          timezoneId: "UTC",
          decision: { type: "dismiss" },
        },
        replayRequest("replay-decision"),
      ),
  },
] as const;

test.each(cases)(
  "$name sends the exact API body without cache metadata, keyed only by its caller",
  async ({ body, idempotencyKey, method, path, response, send }) => {
    responses = [response];
    await send();
    expect(requests).toEqual([{ method, body }]);
    expect(transportRequests).toHaveLength(1);
    const request = transportRequests.at(0);
    expect(request?.url).toEndWith(path);
    expect(request?.method).toBe(method);
    // Replayable writes carry the caller's key unchanged; the others none.
    expect(request?.headers.get("Idempotency-Key") ?? null).toBe(
      idempotencyKey,
    );
  },
);

test.each([
  { status: 404, code: "time_entry_not_found", outcome: "deleted" },
  // Billing is switched off for this person; the entry still exists.
  { status: 404, code: undefined, outcome: "refused" },
  { status: 409, code: undefined, outcome: "refused" },
])("a delete answered $status $code counts as $outcome", async (answer) => {
  globalThis.fetch = Object.assign(
    async () =>
      Response.json(
        { code: answer.code, message: "Answer" },
        { status: answer.status },
      ),
    { preconnect: originalFetch.preconnect },
  );
  const outcome = await deleteTimeEntry("matter", {
    id: "entry",
    updatedAt: null,
  }).then(
    () => "deleted",
    (error: unknown) =>
      APIError.is(error) && error.status === answer.status
        ? "refused"
        : "unknown",
  );
  expect(outcome).toBe(answer.outcome);
});
