import { expect, test } from "bun:test";

import { createApiClient } from "@stll/api-client";
import { CONTACT_IMPORT_SCHEMA_VERSION } from "@stll/api-contract";
import type { contactExport } from "@stll/api-contract/contact-export";
import {
  type BrowserOperations,
  browserOperations,
  browserResponseContract,
} from "@stll/api-contract/operations";
import type { ChatTurnResumeProbe } from "@stll/chat/resume-contract";

const clientFor = (response: Response) =>
  createApiClient<BrowserOperations<ChatTurnResumeProbe>>(
    "https://api.example",
    {
      responseContract: browserResponseContract,
      fetcher: async () => response,
    },
  ).v1;

type Client = ReturnType<typeof clientFor>;
const calls = () => {
  const threadId = Bun.randomUUIDv7();
  const turn = (api: Client) =>
    api.chat.threads({ threadId }).turns({ turnId: Bun.randomUUIDv7() });
  return [
    async (api: Client) =>
      await api.contacts({ contactId: Bun.randomUUIDv7() }).get(),
    async (api: Client) => await api.contacts.export.get(),
    async (api: Client) =>
      await api.contacts.export.get({ query: { format: "csv" } }),
    async (api: Client) =>
      await api.contacts.export.get({ query: { format: "json" } }),
    async (api: Client) =>
      await api.chat["tool-grants"].coverage.get({
        query: { threadId, toolName: "search" },
      }),
    async (api: Client) => await turn(api).resume.get(),
    async (api: Client) => await turn(api).join.get(),
  ];
};

test("the exercised client calls cover exactly the enrolled operations", async () => {
  const exercised = new Set<string>();
  const client = createApiClient<BrowserOperations<ChatTurnResumeProbe>>(
    "https://api.example",
    {
      responseContract: browserResponseContract,
      onScopedResponse: ({ scope }) => {
        exercised.add(`${scope.method} ${scope.routeTemplate}`);
      },
      fetcher: async () =>
        Response.json({ message: "Missing" }, { status: 404 }),
    },
  );
  for (const call of calls()) {
    const result = await call(client.v1);
    expect(result.error).toEqual({
      status: 404,
      value: { message: "Missing" },
    });
  }
  expect(exercised).toEqual(
    new Set(browserOperations.map(({ method, path }) => `${method} ${path}`)),
  );
});

test("browser calls refuse undeclared statuses, incorrect media and unreadable refusals", async () => {
  for (const [reason, makeResponse] of [
    ["status", () => Response.json({}, { status: 201 })],
    ["status", () => Response.json({}, { status: 418 })],
    [
      "media",
      () =>
        new Response("document", {
          headers: { "content-type": "application/pdf" },
        }),
    ],
    ["media", () => new Response("retry", { status: 503 })],
    [
      "malformed-json",
      () =>
        new Response("{", {
          status: 422,
          headers: { "content-type": "application/json" },
        }),
    ],
    [
      "empty",
      () =>
        new Response(null, {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
    ],
  ] as const) {
    for (const call of calls()) {
      const response = makeResponse();
      const result = await call(clientFor(response));
      expect(result).toMatchObject({
        data: null,
        status: 0,
        error: { kind: "protocol", cause: { reason } },
      });
      if (response.body) {
        expect(response.bodyUsed).toBe(true);
      }
    }
  }
});

test("a contact export accepts only the requested format, including the CSV default", async () => {
  const csv = () =>
    new Response("name", {
      headers: { "content-type": "Text/CSV; charset=UTF-8" },
    });
  const payload = {
    version: CONTACT_IMPORT_SCHEMA_VERSION,
    contacts: [],
  } satisfies Parameters<typeof contactExport.encodeJsonFile>[0];
  const json = () => Response.json(payload);
  for (const format of ["csv", "json", undefined] as const) {
    const options = format === undefined ? {} : { query: { format } };
    const expected = format === "json" ? json : csv;
    const other = format === "json" ? csv : json;
    const response = expected();
    const result = await clientFor(response).contacts.export.get(options);
    expect(result.data).toEqual(format === "json" ? payload : "name");
    expect(response.bodyUsed).toBe(true);
    const wrong = await clientFor(other()).contacts.export.get(options);
    expect(wrong.error).toMatchObject({
      kind: "protocol",
      cause: { reason: "media" },
    });
  }
});

test("a JSON contact export needs its declared version and contact list", async () => {
  for (const payload of [
    { contacts: [] },
    { version: CONTACT_IMPORT_SCHEMA_VERSION + 1, contacts: [] },
    { version: CONTACT_IMPORT_SCHEMA_VERSION, contacts: {} },
  ]) {
    const result = await clientFor(Response.json(payload)).contacts.export.get({
      query: { format: "json" },
    });
    expect(result.error).toMatchObject({
      kind: "protocol",
      cause: { reason: "body" },
    });
  }
});

test("a join can stream or settle, while a probe only accepts JSON", async () => {
  const turn = (response: Response) =>
    clientFor(response)
      .chat.threads({ threadId: Bun.randomUUIDv7() })
      .turns({ turnId: Bun.randomUUIDv7() });
  const stream = () =>
    new Response("data: event\n\n", {
      headers: { "content-type": "Text/Event-Stream; charset=utf-8" },
    });
  const response = stream();
  const opened = await turn(response).join.get();
  expect(Object.is(opened.data, response.body)).toBe(true);
  expect(response.bodyUsed).toBe(false);
  await response.body?.cancel();
  expect((await turn(stream()).resume.get()).error).toMatchObject({
    kind: "protocol",
  });
  for (const body of ["", "null", "{", "[]", "false", '""']) {
    const invalid = new Response(body, {
      headers: { "content-type": "Application/JSON; charset=utf-8" },
    });
    expect((await turn(invalid).join.get()).error).toMatchObject({
      kind: "protocol",
    });
  }
});

test("failed cancellation preserves the protocol error and reports only the route template", async () => {
  const response = new Response(
    new ReadableStream<Uint8Array>({
      async cancel() {
        throw new DOMException("Disconnected", "AbortError");
      },
    }),
    { headers: { "content-type": "text/plain" } },
  );
  const contactId = Bun.randomUUIDv7();
  const result = await clientFor(response).contacts({ contactId }).get();
  expect(result.error).toMatchObject({
    kind: "protocol",
    cause: {
      reason: "media",
      cancellation: "failed",
      method: "GET",
      routeTemplate: "/v1/contacts/:contactId",
      httpStatus: 200,
    },
  });
  expect(JSON.stringify(result.error)).not.toContain(contactId);
});
