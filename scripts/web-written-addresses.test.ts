import { expect, test } from "bun:test";

import { webWriteSources } from "./web-write-sources";
import {
  addressReaches,
  ANY_TEXT,
  RECEIVERS,
  writtenAddresses,
} from "./web-written-addresses";

const IMPORTS = `
  import { apiUrl, browserApiBaseUrl, browserApiRootUrl } from "@/lib/api-url";
  import { MCP_HTTP_PATH } from "@stll/api-contract/mcp";
`;
const ROUTE = "/v1/notes/:matterId";
const reaches = (text: string, route = ROUTE) =>
  [
    ...writtenAddresses([
      { file: "apps/web/src/a.ts", text: `${IMPORTS}${text}` },
    ]),
  ].some((address) => addressReaches(address, route));

test.each([
  ["a template", `send(apiUrl(\`/notes/\${id}\`));`],
  ["concatenation", 'send(apiUrl("/notes/" + id));'],
  ["concatenation without a helper", 'send(base + "/v1/notes/" + id);'],
  ["a computed segment", `send(apiUrl(\`/\${area}/\${id}\`));`],
  ["a constant", `const NOTES = "/notes"; send(apiUrl(\`\${NOTES}/\${id}\`));`],
  ["either of two", `send(apiUrl(old ? "/labels" : \`/notes/\${id}\`));`],
  ["a helper", `const to = (id) => \`/notes/\${id}\`; send(apiUrl(to(1)));`],
  [
    "an encoded segment",
    `send(apiUrl(\`/notes/\${encodeURIComponent(id)}\`));`,
  ],
  [
    "a segment encoded whole",
    `send(apiUrl(\`/\${encodeURIComponent(area)}/1\`));`,
  ],
  ["a parameter", "const post = (path) => send(apiUrl(path));"],
  [
    "a name with two values",
    'let at = "/labels"; at = next; send(apiUrl(at));',
  ],
  ["a helper out of reach", "send(apiUrl(pathOf(id)));"],
  ["the helper handed on", "paths.map(apiUrl);"],
  [
    "the helper exported again",
    'export { apiUrl as to } from "@/lib/api-url";',
  ],
  ["the helper loaded late", 'const to = await import("@/lib/api-url");'],
  [
    "the helper by another path",
    'import { apiUrl as to } from "../lib/api-url"; send(to(path));',
  ],
  ["a base and a computed path", `send(\`\${browserApiBaseUrl()}/\${path}\`);`],
  ["a base and an address", "send(new URL(path, browserApiBaseUrl()));"],
  ["the root and a computed path", "send(browserApiRootUrl(path));"],
  [
    "the root and the version",
    `send(browserApiRootUrl(\`/v1/notes/\${id}\`));`,
  ],
])("%s may reach the route it can spell", (_, text) => {
  expect(reaches(text)).toBe(true);
});

test.each<[string, string, string?]>([
  ["another resource", `send(apiUrl(\`/labels/\${id}\`));`],
  ["a shorter address with its query", 'send(apiUrl("/notes?all=1"));'],
  [
    "a longer address",
    `send(apiUrl(\`/notes/\${id}/pages/last?all=1\`));`,
    "/v1/notes",
  ],
  [
    "an encoded segment before another",
    `send(apiUrl(\`/notes/\${encodeURIComponent(id)}/files\`));`,
    "/v1/notes/:matterId/pages/:page",
  ],
  ["a path outside the version", 'send(browserApiRootUrl("/health"));'],
  ["an imported path", `show(\`\${browserApiBaseUrl()}\${MCP_HTTP_PATH}\`);`],
  ["another server", 'open("https://models.example.com/v1/notes/1");'],
  [
    "a base compared",
    "const base = browserApiBaseUrl(); if (base === undefined) stop();",
  ],
  [
    "a base trimmed before a whole path",
    `show(\`\${browserApiBaseUrl().replace(/\\/$/u, "")}/mcp?a=1\`);`,
  ],
  [
    "a base handed to one of the receivers",
    'import { sessionReadUrl } from "@/boot-prefetch"; send(sessionReadUrl(browserApiBaseUrl()));',
  ],
  ["a URL object sent at once", 'fetch(new URL(apiUrl("/labels?")));'],
  ["a URL object read at once", 'send(new URL(apiUrl("/labels?")).href);'],
  ["its text", 'send(new URL(apiUrl("/labels?")).toString());'],
  ["a name that only looks like the mount", 'open("/apiary/" + path);'],
])("%s does not reach it", (...[, text, route]) => {
  expect(reaches(text, route)).toBe(false);
});

test.each([
  ["to a function", "client(browserApiBaseUrl());"],
  ["to a function beside a path", "postTo(browserApiBaseUrl(), path);"],
  ["to a method", "http.post(browserApiBaseUrl());"],
  ["into an object", "const options = { base: browserApiBaseUrl() };"],
  ["into a list", 'send([browserApiBaseUrl(), path].join("/"));'],
  ["to concat", "send(browserApiBaseUrl().concat(path));"],
  ["out of a helper", "const root = () => browserApiBaseUrl();"],
  ["out of the module", "export const root = browserApiBaseUrl();"],
  ["out of the module later", "const a = browserApiBaseUrl(); export { a };"],
  ["as a function", "const root = browserApiBaseUrl;"],
  ["into a name with two values", "let root = browserApiBaseUrl(); root = a;"],
  ["through a constant", "const root = browserApiBaseUrl(); send(root, path);"],
  ["with only a slash", `send(\`\${browserApiBaseUrl()}/\`, path);`],
  ["behind a branch in an address", `send(\`\${f(browserApiBaseUrl())}/x\`);`],
  ["to a namesake of a receiver", "sessionReadUrl(browserApiBaseUrl());"],
  ["straight from the setting", "client(env.VITE_API_URL);"],
  ["straight from the browser's setting", "client(env.VITE_BROWSER_API_URL);"],
  ["from a setting named in text", 'client(env["VITE_API_URL"]);'],
  ["from a setting before a path", `send(\`\${env.VITE_API_URL}\${path}\`);`],
  ["from a setting taken out", "const { VITE_API_URL } = env;"],
  ["from a setting taken out anew", "const { VITE_API_URL: at } = env;"],
  ["into a key", "send(clients[browserApiBaseUrl()]);"],
  ["by its mount", 'send("/api/" + path);'],
])("a base that goes %s may reach every route", (_, text) => {
  expect(reaches(text)).toBe(true);
  expect(reaches(text, "/v1/any/other/route")).toBe(true);
});

test.each([
  ["path", "const u = new URL(browserApiBaseUrl()); u.pathname = path;"],
  ["whole", 'const u = new URL(apiUrl("/labels")); u.href = path;'],
  ["path by a function", 'send(new URL(apiUrl("/labels")));'],
  ["path from outside", 'export const at = new URL(apiUrl("/labels"));'],
  ["query alone", 'const u = new URL(apiUrl("/labels")); u.search = "?a";'],
  ["path in brackets", 'send((new URL(apiUrl("/labels"))));'],
  [
    "path on either branch",
    'const u = a ? new URL(apiUrl("/labels")) : new URL(apiUrl("/tags")); send(u);',
  ],
  [
    "path of its type",
    'export const at = new URL(apiUrl("/a")) satisfies URL;',
  ],
  [
    "path by a fetch of its own",
    'const fetch = f; fetch(new URL(apiUrl("/a")));',
  ],
  ["path by another", 'send(new URL("/v1/notes/1", apiUrl("/labels")).href);'],
  ["path by a computed one", 'send(new URL(path, apiUrl("/labels")).href);'],
  ["path by a step back", 'send(new URL("../a", apiUrl("/labels/1")).href);'],
  ["path by a step back in it", 'send(apiUrl("/labels/../notes/1"));'],
  ["text", 'send(apiUrl("/labels").replace("labels", area));'],
  ["text later", 'const u = apiUrl("/labels"); send(u.replace("labels", a));'],
])("an address whose %s may change reaches every route", (_, text) => {
  expect(reaches(text)).toBe(true);
});

test("an address too long to read may reach every route", () => {
  const choice = `\${a ? "x" : "y"}`;
  expect(
    reaches(`send(\`\${browserApiBaseUrl()}/x${choice.repeat(8)}\`);`),
  ).toBe(true);
});

test("the app still hands a base to each receiver", () => {
  const { sources } = webWriteSources();
  const unused = [...RECEIVERS.keys()].filter((receiver) => {
    const [name = ""] = receiver.split(" of ");
    const others = new Map(RECEIVERS);
    others.delete(receiver);
    return !sources.some(
      (source) =>
        source.text.includes(name) &&
        !writtenAddresses([source]).has(ANY_TEXT) &&
        writtenAddresses([source], others).has(ANY_TEXT),
    );
  });
  expect(unused).toEqual([]);
});

test("text nothing could read reaches every route, a parameter one segment", () => {
  expect(addressReaches(ANY_TEXT, ROUTE)).toBe(true);
  expect(addressReaches("/v1/notes/1", ROUTE)).toBe(true);
  expect(addressReaches("/v1/notes/1/2", ROUTE)).toBe(false);
  expect(addressReaches("/v1/notes/", ROUTE)).toBe(false);
  expect(addressReaches(`/v1/no${ANY_TEXT}`, ROUTE)).toBe(true);
});
