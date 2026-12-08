import { afterAll, expect, test } from "bun:test";

import * as apiContract from "@stll/api-contract";
import {
  CHAT_INTERRUPTS_COMMITTED_HEADER,
  CHAT_RESPONSE_HEADERS,
  CHAT_TURN_ID_HEADER,
  REQUEST_ID_HEADER,
} from "@stll/api-contract";
import * as chatCommandContract from "@stll/api-contract/chat-command";
import { CHAT_COMMAND_ID_HEADER } from "@stll/api-contract/chat-command";
import {
  CLAUSE_WARNINGS_HEADER,
  UNDECIDED_CONDITIONS_HEADER,
} from "@stll/api-contract/template-fill-headers";

import { createHttpApp } from "@/api/http/app";
import { cors } from "@/api/http/cors";
import { routes } from "@/api/http/route";
import { serveForTest } from "@/api/tests/helpers/test-server";

import { CORS_EXPOSED_HEADERS } from "./security-headers";

const ALLOWED_ORIGIN = "https://app.example";

const server = serveForTest(
  createHttpApp({
    middleware: [
      cors({
        isAllowedOrigin: (origin) => origin === ALLOWED_ORIGIN,
        methods: ["GET"],
        allowedHeaders: ["Content-Type"],
        exposedHeaders: CORS_EXPOSED_HEADERS,
        maxAgeSeconds: 60,
      }),
    ],
    routes: routes({
      "/download": {
        GET: {
          access: "public",
          config: { effect: "read" },
          run: async () =>
            await Promise.resolve(
              new Response("document", {
                headers: {
                  [CLAUSE_WARNINGS_HEADER]: "1000000",
                  [REQUEST_ID_HEADER]: "req_download",
                },
              }),
            ),
        },
      },
      "/chat": {
        GET: {
          access: "public",
          config: { effect: "read" },
          run: async () =>
            await Promise.resolve(
              Response.json(
                { code: "internal_server_error" },
                {
                  status: 500,
                  headers: {
                    [CHAT_INTERRUPTS_COMMITTED_HEADER]: "approval_tool-save",
                    [CHAT_TURN_ID_HEADER]: "turn-1",
                  },
                },
              ),
            ),
        },
      },
      "/challenge": {
        GET: {
          access: "public",
          config: { effect: "read" },
          run: async () =>
            await Promise.resolve(
              new Response(null, {
                status: 401,
                headers: {
                  "WWW-Authenticate": 'Bearer error="invalid_token"',
                  "Access-Control-Expose-Headers": "WWW-Authenticate",
                },
              }),
            ),
        },
      },
    }),
  }),
);

afterAll(async () => {
  await server.stop();
});

const exposedHeaders = (response: Response): string[] | undefined =>
  response.headers
    .get("Access-Control-Expose-Headers")
    ?.split(",")
    .map((header) => header.trim().toLowerCase());

test("cross-origin downloads expose bounded clause warning counts and request receipts", async () => {
  const response = await server.fetch(
    new Request("http://localhost/download", {
      headers: { Origin: ALLOWED_ORIGIN },
    }),
  );
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
    ALLOWED_ORIGIN,
  );
  expect(exposedHeaders(response)).toContain(
    CLAUSE_WARNINGS_HEADER.toLowerCase(),
  );
  expect(exposedHeaders(response)).toContain(REQUEST_ID_HEADER);
  expect(response.headers.get(CLAUSE_WARNINGS_HEADER)).toBe("1000000");
  expect(response.headers.get(REQUEST_ID_HEADER)).toBe("req_download");
});

test("a download from another origin exposes nothing", async () => {
  const response = await server.fetch(
    new Request("http://localhost/download", {
      headers: { Origin: "https://elsewhere.example" },
    }),
  );
  expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  expect(response.headers.get("Access-Control-Expose-Headers")).toBeNull();
});

test("cross-origin downloads expose undecided AI conditions", () => {
  expect(CORS_EXPOSED_HEADERS).toContain(UNDECIDED_CONDITIONS_HEADER);
  expect(CORS_EXPOSED_HEADERS).toContain("X-Ai-Field-Errors");
  expect(CORS_EXPOSED_HEADERS).toContain("Idempotency-Replayed");
});

test("a cross-origin answer keeps the headers its handler already exposed", async () => {
  const response = await server.fetch(
    new Request("http://localhost/challenge", {
      headers: { Origin: ALLOWED_ORIGIN },
    }),
  );
  expect(response.status).toBe(401);
  const exposed = exposedHeaders(response);
  expect(exposed).toContain("www-authenticate");
  expect(exposed).toContain(REQUEST_ID_HEADER);
  expect(
    exposed?.filter((header) => header === "www-authenticate"),
  ).toHaveLength(1);
});

test("a page on another origin reads every header a chat answer carries", async () => {
  const response = await server.fetch(
    new Request("http://localhost/chat", {
      headers: { Origin: ALLOWED_ORIGIN },
    }),
  );
  const exposed = exposedHeaders(response);
  for (const header of CHAT_RESPONSE_HEADERS) {
    expect(exposed).toContain(header);
  }
  expect(response.headers.get(CHAT_INTERRUPTS_COMMITTED_HEADER)).toBe(
    "approval_tool-save",
  );
});

test("every chat header the contract names is a response header CORS exposes, or the command id a request sends", () => {
  const chatHeaders = [
    ...Object.values(apiContract),
    ...Object.values(chatCommandContract),
  ].filter(
    (value): value is string =>
      typeof value === "string" && value.startsWith("x-stella-chat-"),
  );
  expect(chatHeaders).toContain(CHAT_INTERRUPTS_COMMITTED_HEADER);
  for (const header of new Set(chatHeaders)) {
    if (header === CHAT_COMMAND_ID_HEADER) {
      continue;
    }
    expect<readonly string[]>(CHAT_RESPONSE_HEADERS).toContain(header);
    expect(CORS_EXPOSED_HEADERS).toContain(header);
  }
});
