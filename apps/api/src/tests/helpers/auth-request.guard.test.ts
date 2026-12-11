/**
 * Test requests reach an auth instance only through `sendAuthRequest`, which
 * gives each one a client address of its own. The auth rate limits are keyed
 * by address; a request built without one lands in the bucket every other
 * address-less request of the run shares, so one suite's posts could spend
 * another's budget. This scan fails on any test source that calls or passes
 * an auth instance's `handler` itself, or mints addresses from a counter or a
 * random suffix instead of `testClientAddress`.
 */

import { describe, expect, test } from "bun:test";
import path from "node:path";

import { type Node, parseSource, walk } from "@stll/scripts/src/syntax-tree";

import {
  sendAuthRequest,
  testClientAddress,
} from "@/api/tests/helpers/auth-request";

const API_ROOT = path.resolve(import.meta.dir, "../../..");
/** The one module that hands requests to an auth instance. */
const HELPER = "src/tests/helpers/auth-request.ts";
const AUTH_CLIENT_ADDRESS_HEADER_NAME = "AUTH_CLIENT_ADDRESS_HEADER";

type Offence = { kind: "auth-handler" | "address-generator"; line: number };

/** `auth`, `retryAuth`, `getAuth()`, `createTestAuth()`, `context.auth`. */
const namesAuthInstance = (node: Node): boolean => {
  if (node.type === "AwaitExpression") {
    return namesAuthInstance(node.argument);
  }
  if (
    node.type === "ParenthesizedExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "ChainExpression"
  ) {
    return namesAuthInstance(node.expression);
  }
  const namesAuth = (name: string) => /^auth$|Auth$/u.test(name);
  if (node.type === "Identifier") {
    return namesAuth(node.name);
  }
  if (node.type === "CallExpression") {
    return node.callee.type === "Identifier"
      ? namesAuth(node.callee.name)
      : namesAuthInstance(node.callee);
  }
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.property.type === "Identifier" &&
    namesAuth(node.property.name)
  );
};

/** `.handler`, `["handler"]` or a `{ handler }` binding. */
const isHandlerKey = (key: Node, computed: boolean): boolean =>
  computed
    ? key.type === "Literal" && key.value === "handler"
    : key.type === "Identifier" && key.name === "handler";

/** `198.51.100.${n}`: an IPv4 address minted from a counter or a random. */
const isIpv4Generator = (node: Node): boolean =>
  node.type === "TemplateLiteral" &&
  node.expressions.length > 0 &&
  /^\d{1,3}\.\d{1,3}\.(?:\d{1,3}\.)?$/u.test(
    node.quasis.at(0)?.value.cooked ?? "",
  );

const findOffences = (file: string, source: string): Offence[] => {
  const parsed = parseSource(file, source);
  const offences: Offence[] = [];
  const lineOf = (node: Node): number => parsed.locate(node.start).line;
  const sendsAuthRequests =
    source.includes(AUTH_CLIENT_ADDRESS_HEADER_NAME) ||
    source.includes("sendAuthRequest");
  walk(parsed.program, (node) => {
    if (
      node.type === "MemberExpression" &&
      isHandlerKey(node.property, node.computed) &&
      namesAuthInstance(node.object)
    ) {
      offences.push({ kind: "auth-handler", line: lineOf(node) });
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "ObjectPattern" &&
      node.init !== null &&
      namesAuthInstance(node.init) &&
      node.id.properties.some(
        (property) =>
          property.type === "Property" &&
          isHandlerKey(property.key, property.computed),
      )
    ) {
      offences.push({ kind: "auth-handler", line: lineOf(node) });
    }
    if (sendsAuthRequests && isIpv4Generator(node)) {
      offences.push({ kind: "address-generator", line: lineOf(node) });
    }
  });
  return offences;
};

/** Test files, test helpers and fixtures: the code that builds requests. */
const testSources = async (): Promise<{ file: string; source: string }[]> =>
  await Promise.all(
    [
      ...new Bun.Glob("src/**/*.{ts,tsx}").scanSync({ cwd: API_ROOT }),
      ...new Bun.Glob("scripts/**/*.ts").scanSync({ cwd: API_ROOT }),
    ]
      .filter(
        (file) =>
          /\.(?:test|fixture)\.tsx?$/u.test(file) ||
          file.startsWith("src/tests/"),
      )
      .toSorted()
      .map(async (file) => ({
        file,
        source: await Bun.file(path.join(API_ROOT, file)).text(),
      })),
  );

/** Only sources naming a handler or an address can offend; parse just those. */
const mayOffend = (source: string): boolean =>
  source.includes("handler") ||
  source.includes(AUTH_CLIENT_ADDRESS_HEADER_NAME) ||
  source.includes("sendAuthRequest");

describe("auth test request guard", () => {
  test("test sources send auth requests only through sendAuthRequest", async () => {
    const sources = await testSources();
    const candidates = sources.filter(
      ({ file, source }) => file !== HELPER && mayOffend(source),
    );
    // The scan reads the suites it guards; an empty or narrowed glob would
    // pass without reading them.
    expect(candidates.map(({ file }) => file)).toEqual(
      expect.arrayContaining([
        "src/lib/auth/sso.db.test.ts",
        "src/tests/helpers/human-session.ts",
        "src/tests/helpers/oauth-grant.ts",
      ]),
    );
    const offenders = candidates.flatMap(({ file, source }) =>
      findOffences(file, source).map(
        ({ kind, line }) => `${file}:${String(line)} ${kind}`,
      ),
    );
    expect(offenders).toEqual([]);
  });

  test("the helper itself is the one auth handler call the scan sees", async () => {
    const source = await Bun.file(path.join(API_ROOT, HELPER)).text();
    expect(findOffences(HELPER, source).map(({ kind }) => kind)).toEqual([
      "auth-handler",
    ]);
  });

  test("direct auth requests and minted addresses in a fixture are flagged", () => {
    const file = "src/lib/auth/example.db.test.ts";
    const flagged = (source: string) =>
      findOffences(file, source).map(({ kind }) => kind);
    // As the two-factor suite posted its codes before this guard.
    expect(
      flagged(`const verifyTotp = async (cookieHeader: string, code: string) =>
  await getAuth().handler(
    new Request(getAuthEndpointUrl("two-factor/verify-totp"), {
      method: "POST",
      headers: { cookie: cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ code }),
    }),
  );`),
    ).toEqual(["auth-handler"]);
    expect(flagged("const response = await auth.handler(request);")).toEqual([
      "auth-handler",
    ]);
    expect(flagged("await retryAuth.handler(request);")).toEqual([
      "auth-handler",
    ]);
    expect(flagged("await createTestAuth().handler(request);")).toEqual([
      "auth-handler",
    ]);
    expect(flagged("await (await getAuth()).handler(request);")).toEqual([
      "auth-handler",
    ]);
    expect(flagged("serve({ fetch: context.auth.handler });")).toEqual([
      "auth-handler",
    ]);
    expect(flagged("await fixture.getAuth().handler(request);")).toEqual([
      "auth-handler",
    ]);
    expect(flagged('await auth["handler"](request);')).toEqual([
      "auth-handler",
    ]);
    expect(flagged("const { handler } = getAuth();")).toEqual(["auth-handler"]);
    expect(
      flagged(`let requests = 0;
const headers = {
  [AUTH_CLIENT_ADDRESS_HEADER]: \`198.51.100.\${String(++requests)}\`,
};`),
    ).toEqual(["address-generator"]);
    // As the single sign-on helper minted its addresses before this guard.
    expect(
      flagged(`const address = \`203.0.113.\${String(Math.floor(Math.random() * 254) + 1)}\`;
await sendAuthRequest(auth, request);`),
    ).toEqual(["address-generator"]);
  });

  test("endpoint handlers, the helper and fixed addresses pass", () => {
    const file = "src/handlers/example.test.ts";
    const flagged = (source: string) =>
      findOffences(file, source).map(({ kind }) => kind);
    expect(flagged("await endpoint.handler(context);")).toEqual([]);
    expect(flagged("await sendMessage.handler(context);")).toEqual([]);
    expect(flagged("await sendAuthRequest(getAuth(), request);")).toEqual([]);
    expect(
      flagged(
        'const headers = { [AUTH_CLIENT_ADDRESS_HEADER]: "198.51.100.25" };',
      ),
    ).toEqual([]);
    // Rate-limit suites outside auth keep their own address series.
    expect(flagged(`const address = \`192.0.2.\${index + 1}\`;`)).toEqual([]);
  });
});

describe("sendAuthRequest", () => {
  const echo = {
    handler: async (request: Request) =>
      await Promise.resolve(
        new Response(request.headers.get("x-stella-client-address")),
      ),
  };

  test("gives every request without an address one of its own", async () => {
    const addresses = await Promise.all(
      Array.from(
        { length: 64 },
        async () =>
          await (
            await sendAuthRequest(echo, new Request("https://example.test/"))
          ).text(),
      ),
    );
    expect(new Set(addresses).size).toBe(addresses.length);
    for (const address of addresses) {
      expect(address).toMatch(/^2001:db8:[0-9a-f]{1,4}:[0-9a-f]{1,4}::1$/u);
    }
  });

  test("keeps an address the request names", async () => {
    const address = testClientAddress();
    const response = await sendAuthRequest(
      echo,
      new Request("https://example.test/", {
        headers: { "x-stella-client-address": address },
      }),
    );
    expect(await response.text()).toBe(address);
  });
});
