import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import path from "node:path";

import { refusalOwner } from "@/api/dev/local-stack-refusals";
import {
  OUTBOUND_URL_LENGTH,
  outboundRequests,
  SafeOutboundFetchError,
} from "@/api/lib/safe-outbound-fetch";

const API_ROOT = path.resolve(import.meta.dir, "../..");
const STAND_IN_PRELOAD = "./src/dev/register-local-microsoft.ts";
const FETCH_PRELOAD = "./src/tests/local-stack-fetch.ts";
const WITH_STAND_IN = ["--preload", STAND_IN_PRELOAD] as const;
const WITH_FETCH = ["--preload", FETCH_PRELOAD] as const;
const STAND_IN = "http://127.0.0.1:4010";
const REPORT = `${STAND_IN}/refused`;

const answered = async () =>
  await Promise.resolve(
    Result.err(new SafeOutboundFetchError({ message: "Not sent by the test" })),
  );
const spyOnRequests = () => ({
  bytes: spyOn(outboundRequests, "bytes").mockImplementation(answered),
  stream: spyOn(outboundRequests, "stream").mockImplementation(answered),
  resolvedBytes: spyOn(outboundRequests, "resolvedBytes").mockImplementation(
    async ({ url }) =>
      url.href === REPORT
        ? await Promise.resolve(
            Result.ok({
              body: new ArrayBuffer(0),
              headers: new Headers(),
              ok: true,
              status: 200,
            }),
          )
        : await answered(),
  ),
  resolvedStream: spyOn(outboundRequests, "resolvedStream").mockImplementation(
    answered,
  ),
});
let spies: ReturnType<typeof spyOnRequests>;

beforeAll(async () => {
  spies = spyOnRequests();
  process.execArgv.push("--preload", FETCH_PRELOAD);
  // The preload keeps the requests it finds, here the spies, to send with. A
  // name of its own loads it again when the file is repeated in one process.
  await import(
    `${path.resolve(API_ROOT, STAND_IN_PRELOAD)}?run=${Bun.randomUUIDv7()}`
  );
  process.execArgv.splice(-2);
});

// Takes the preload's requests out again as well, for the files after this one.
afterAll(() => {
  mock.restore();
});

afterEach(() => {
  for (const spy of Object.values(spies)) {
    spy.mockClear();
  }
});

const requestTo = (url: string) => ({
  url,
  method: "POST",
  headers: { authorization: "Bearer token" },
  body: "content",
  maxBytes: 4096,
  timeoutMs: 5000,
});

/** The hosts named to the stand-in as refused, in order. */
const reported = () =>
  spies.resolvedBytes.mock.calls.flatMap(([{ body, url }]) =>
    url.href === REPORT && typeof body === "string" ? [body] : [],
  );
const sentBytes = () =>
  spies.resolvedBytes.mock.calls.filter(([{ url }]) => url.href !== REPORT);

test.each([
  "https://login.microsoftonline.com/tenant/oauth2/v2.0/token",
  "https://graph.microsoft.com/v1.0/me?$select=id",
  "https://GRAPH.microsoft.com/v1.0/me",
  "https://local-microsoft.sharepoint.com/upload/1",
])("%s goes to the stand-in and nowhere else", async (url) => {
  const request = requestTo(url);
  await outboundRequests.bytes(request);
  await outboundRequests.stream(request);
  const asked = new URL(url);
  expect(sentBytes()).toHaveLength(1);
  expect(spies.resolvedStream).toHaveBeenCalledTimes(1);
  for (const sent of [
    sentBytes()[0]?.[0],
    spies.resolvedStream.mock.calls[0]?.[0],
  ]) {
    expect(sent?.url.href).toBe(`${STAND_IN}${asked.pathname}${asked.search}`);
    expect(sent?.addresses).toEqual([{ address: "127.0.0.1", family: 4 }]);
    expect(Object.fromEntries(new Headers(sent?.headers))).toEqual({
      authorization: "Bearer token",
      "x-forwarded-host": asked.hostname,
    });
    expect(sent).toMatchObject({ body: "content", method: "POST" });
  }
  expect(spies.bytes).not.toHaveBeenCalled();
  expect(spies.stream).not.toHaveBeenCalled();
  expect(reported()).toEqual([]);
});

test.each([
  ["credentials", "https://user:secret@graph.microsoft.com/v1.0/me"],
  ["a user name", "https://user@graph.microsoft.com/v1.0/me"],
  ["a fragment", "https://graph.microsoft.com/v1.0/me#part"],
  ["too many characters", `https://graph.microsoft.com/${"x".repeat(3000)}`],
])("a Microsoft address with %s is refused", async (_reason, url) => {
  const request = requestTo(url);
  expect(Result.isError(await outboundRequests.bytes(request))).toBe(true);
  expect(Result.isError(await outboundRequests.stream(request))).toBe(true);
  for (const spy of Object.values(spies)) {
    expect(spy).not.toHaveBeenCalled();
  }
});

test("a longer Microsoft address passes where the caller admits it", async () => {
  const url = `https://graph.microsoft.com/${"x".repeat(3000)}`;
  await outboundRequests.stream({
    ...requestTo(url),
    urlLength: OUTBOUND_URL_LENGTH.long,
  });
  expect(spies.resolvedStream).toHaveBeenCalledTimes(1);
});

test.each([
  ["example.test", "https://example.test/v1.0/me"],
  [
    "graph.microsoft.com.example.test",
    "https://graph.microsoft.com.example.test/v1.0/me",
  ],
  ["graph.microsoft.com.", "https://graph.microsoft.com./v1.0/me"],
  ["example.test", "https://example.test/?host=graph.microsoft.com"],
  ["example.test", "https://graph.microsoft.com@example.test/v1.0/me"],
  ["other.sharepoint.com", "https://other.sharepoint.com/upload/1"],
  ["graph.microsoft.com:8443", "https://graph.microsoft.com:8443/v1.0/me"],
  ["graph.microsoft.com", "http://graph.microsoft.com/v1.0/me"],
  ["a look-alike name", "https://gräph.microsoft.com/v1.0/me"],
  ["localhost.example.test", "https://localhost.example.test/"],
  ["169.254.169.254", "http://169.254.169.254/latest/meta-data"],
  ["0.0.0.0", "http://0.0.0.0/"],
  ["[2606:4700::1111]", "https://[2606:4700::1111]/"],
])("%s is refused and named to the stand-in", async (_host, url) => {
  const request = requestTo(url);
  const { host } = new URL(url);
  expect(Result.isError(await outboundRequests.bytes(request))).toBe(true);
  expect(Result.isError(await outboundRequests.stream(request))).toBe(true);
  expect(reported()).toEqual([
    JSON.stringify({ hosts: [host] }),
    JSON.stringify({ hosts: [host] }),
  ]);
  expect(sentBytes()).toEqual([]);
  expect(spies.resolvedStream).not.toHaveBeenCalled();
  expect(spies.bytes).not.toHaveBeenCalled();
  expect(spies.stream).not.toHaveBeenCalled();
});

test.each([
  "http://127.0.0.1:4010/v1.0/me",
  "http://localhost:9000/bucket",
  "http://0x7f000001/",
  "http://127.1/",
  "http://[::1]:3001/",
  "not an address",
])("%s keeps its ordinary checks", async (url) => {
  const request = requestTo(url);
  await outboundRequests.bytes(request);
  await outboundRequests.stream(request);
  // The very same options reach the ordinary request.
  expect(spies.bytes.mock.calls[0]?.[0]).toBe(request);
  expect(spies.stream.mock.calls[0]?.[0]).toBe(request);
  expect(spies.resolvedBytes).not.toHaveBeenCalled();
  expect(spies.resolvedStream).not.toHaveBeenCalled();
});

test("a caller that resolved the name itself reaches this computer only", async () => {
  const at = (address: string) => ({
    addresses: [{ address, family: 4 } as const],
    maxBytes: 4096,
    timeoutMs: 5000,
    url: new URL("https://example.test/"),
  });
  await outboundRequests.resolvedBytes(at("127.0.0.1"));
  await outboundRequests.resolvedStream(at("127.0.0.1"));
  expect(sentBytes()).toHaveLength(1);
  expect(spies.resolvedStream).toHaveBeenCalledTimes(1);

  const away = at("8.8.8.8");
  expect(Result.isError(await outboundRequests.resolvedBytes(away))).toBe(true);
  expect(Result.isError(await outboundRequests.resolvedStream(away))).toBe(
    true,
  );
  expect(sentBytes()).toHaveLength(1);
  expect(spies.resolvedStream).toHaveBeenCalledTimes(1);
  expect(reported()).toHaveLength(2);
});

const LOCAL_DEV = { NODE_ENV: "development", STELLA_LOCAL_DEV: "1" };

const runWithPreload = (
  script: string,
  mode: Record<string, string>,
  preloads: readonly string[] = [...WITH_STAND_IN, ...WITH_FETCH],
) =>
  Bun.spawnSync({
    cmd: [process.execPath, "--no-env-file", ...preloads, "-e", script],
    cwd: API_ROOT,
    env: { ...process.env, ...mode },
  });

// In a process of its own, where the global `fetch` is the real one.
const FETCH_SCRIPT = `
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/away") return Response.redirect("https://example.test/");
      if (pathname === "/on") return Response.redirect("/here");
      if (pathname === "/round") return Response.redirect("/round");
      return new Response("here");
    },
  });
  const outcome = async (target, init) => {
    try {
      const response = await fetch(target, init);
      return response.status === 200 ? await response.text() : response.status;
    } catch (error) {
      return error.message;
    }
  };
  const at = (path) => new URL(path, server.url).href;
  const outcomes = {
    direct: await outcome(at("/here")),
    followed: await outcome(at("/on")),
    asked: await outcome(new Request(at("/on"))),
    manual: await outcome(at("/away"), { redirect: "manual" }),
    away: await outcome(at("/away")),
    round: await outcome(at("/round")),
    outside: await outcome("https://example.test/"),
    data: await outcome("data:text/plain,here"),
  };
  await server.stop(true);
  process.stdout.write(JSON.stringify(outcomes));
`;

test.each([
  ["the stand-in alone", WITH_STAND_IN, "local-stack-fetch"],
  ["the fetch preload alone", WITH_FETCH, "loads the stand-in before"],
  [
    "the fetch preload first",
    [...WITH_FETCH, ...WITH_STAND_IN],
    "loads the stand-in before",
  ],
])("%s does not start", (_name, preloads, reason) => {
  const { exitCode, stderr, stdout } = runWithPreload(
    'process.stdout.write("loaded")',
    LOCAL_DEV,
    preloads,
  );
  expect(stdout.toString()).toBe("");
  expect(exitCode).not.toBe(0);
  expect(stderr.toString()).toContain(reason);
});

test("what the fetch preload refuses is named to the stand-in as well", async () => {
  const error = await refusalOwner()("example.test");
  expect(SafeOutboundFetchError.is(error)).toBe(true);
  expect(reported()).toEqual([JSON.stringify({ hosts: ["example.test"] })]);
});

test("the global fetch stays on this computer, redirects included", () => {
  const { stdout } = runWithPreload(FETCH_SCRIPT, LOCAL_DEV);
  const refused = "example.test is not reachable from the local test stack";
  expect(JSON.parse(stdout.toString())).toEqual({
    direct: "here",
    followed: "here",
    asked: "here",
    manual: 302,
    away: refused,
    round: expect.stringContaining("is not reachable"),
    outside: refused,
    data: "here",
  });
});

test.each([
  { NODE_ENV: "production", STELLA_LOCAL_DEV: "1", loads: false },
  { NODE_ENV: "staging", STELLA_LOCAL_DEV: "1", loads: false },
  { NODE_ENV: "production", STELLA_LOCAL_DEV: "", loads: false },
  { NODE_ENV: "development", STELLA_LOCAL_DEV: "", loads: false },
  { NODE_ENV: "test", STELLA_LOCAL_DEV: "", loads: false },
  { NODE_ENV: "", STELLA_LOCAL_DEV: "", loads: false },
  { NODE_ENV: "development", STELLA_LOCAL_DEV: "1", loads: true },
  { NODE_ENV: "test", STELLA_LOCAL_DEV: "1", loads: true },
])(
  "NODE_ENV=$NODE_ENV STELLA_LOCAL_DEV=$STELLA_LOCAL_DEV loads: $loads",
  ({ loads, ...mode }) => {
    const { exitCode, stderr, stdout } = runWithPreload(
      'process.stdout.write("loaded")',
      mode,
    );
    expect(stdout.toString()).toBe(loads ? "loaded" : "");
    expect(exitCode === 0).toBe(loads);
    if (!loads) {
      expect(stderr.toString()).toMatch(/STELLA_LOCAL_DEV/u);
    }
  },
);
