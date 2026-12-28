import { afterAll, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { CHAT_COMMAND_ID_HEADER } from "@stll/api-contract/chat-command";
import {
  CHAT_RESPONSE_HEADER,
  CHAT_RESPONSE_HEADERS,
} from "@stll/api-contract/chat-response-headers";
import { REQUEST_ID_HEADER } from "@stll/api-contract/request-id-header";
import { SESSION_REFUSED_HEADER } from "@stll/api-contract/session-refusal";
import {
  CLAUSE_WARNINGS_HEADER,
  UNDECIDED_CONDITIONS_HEADER,
} from "@stll/api-contract/template-fill-headers";

import { createHttpApp } from "@/api/http/app";
import { cors } from "@/api/http/cors";
import { routes } from "@/api/http/route";
import {
  InMemoryRateLimitContext,
  rateLimit,
} from "@/api/lib/rate-limit/rate-limit";
import { serveForTest } from "@/api/tests/helpers/test-server";

import { CORS_EXPOSED_HEADERS } from "./security-headers";

const ALLOWED_ORIGIN = "https://app.example";

const apiCors = cors({
  isAllowedOrigin: (origin) => origin === ALLOWED_ORIGIN,
  methods: ["GET"],
  allowedHeaders: ["Content-Type"],
  exposedHeaders: CORS_EXPOSED_HEADERS,
  maxAgeSeconds: 60,
});

const server = serveForTest(
  createHttpApp({
    middleware: [apiCors],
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
                    [CHAT_RESPONSE_HEADER.interruptsCommitted]:
                      "approval_tool-save",
                    [CHAT_RESPONSE_HEADER.turnId]: "turn-1",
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

test("a page on another origin reads that its session was refused", () => {
  expect(CORS_EXPOSED_HEADERS).toContain(SESSION_REFUSED_HEADER);
});

test("a page on another origin reads how long the rate limit asks it to wait", async () => {
  const context = new InMemoryRateLimitContext();
  await using limited = serveForTest(
    createHttpApp({
      middleware: [apiCors],
      routes: routes(
        {
          "/save": {
            GET: {
              access: "public",
              config: { effect: "read" },
              run: async () => await Promise.resolve(new Response("saved")),
            },
          },
        },
        {
          middleware: [
            rateLimit({
              context,
              duration: 60_000,
              generator: () => "page",
              max: 0,
            }),
          ],
        },
      ),
    }),
  );
  const refused = await limited.fetch(
    new Request("http://localhost/save", {
      headers: { Origin: ALLOWED_ORIGIN },
    }),
  );
  context.kill();
  expect(refused.status).toBe(429);
  expect(refused.headers.get("Access-Control-Allow-Origin")).toBe(
    ALLOWED_ORIGIN,
  );
  expect(exposedHeaders(refused)).toContain("retry-after");
  expect(refused.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/u);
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
  expect(response.headers.get(CHAT_RESPONSE_HEADER.interruptsCommitted)).toBe(
    "approval_tool-save",
  );
});

const API_SOURCE_ROOT = path.join(import.meta.dir, "..");
const CONTRACT_SOURCE_ROOT = path.join(
  import.meta.dir,
  "../../../../packages/api-contract/src",
);

const sourcesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return sourcesUnder(full);
    }
    return /\.tsx?$/u.test(entry.name) ? [full] : [];
  });

/**
 * Every chat header named in the API's or the contract's source: a header
 * named outside `CHAT_RESPONSE_HEADER` would reach a page on another origin
 * without CORS exposing it, so it would read as absent there.
 */
test("every chat header the source names is one CHAT_RESPONSE_HEADER names, or the command id a request sends", () => {
  const named = [
    ...sourcesUnder(API_SOURCE_ROOT),
    ...sourcesUnder(CONTRACT_SOURCE_ROOT),
  ].flatMap((file) =>
    [...readFileSync(file, "utf-8").matchAll(/x-stella-chat-[a-z-]+/gu)].map(
      ([header]) => ({ file: path.basename(file), header }),
    ),
  );
  // The scan reads the registry itself, so it finds the headers it holds.
  expect(named.map(({ header }) => header)).toEqual(
    expect.arrayContaining([...CHAT_RESPONSE_HEADERS, CHAT_COMMAND_ID_HEADER]),
  );
  // The command id is a header a request sends, which CORS allows rather
  // than exposes.
  const knownHeaders = new Set<string>([
    ...Object.values(CHAT_RESPONSE_HEADER),
    CHAT_COMMAND_ID_HEADER,
  ]);
  expect(named.filter(({ header }) => !knownHeaders.has(header))).toEqual([]);
});
