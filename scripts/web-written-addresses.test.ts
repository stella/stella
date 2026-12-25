import { expect, test } from "bun:test";

import {
  addressReaches,
  ANY_TEXT,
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
  ["a base handed on alone", "client(browserApiBaseUrl());"],
])("%s does not reach it", (...[, text, route]) => {
  expect(reaches(text, route)).toBe(false);
});

test("text nothing could read reaches every route, a parameter one segment", () => {
  expect(addressReaches(ANY_TEXT, ROUTE)).toBe(true);
  expect(addressReaches("/v1/notes/1", ROUTE)).toBe(true);
  expect(addressReaches("/v1/notes/1/2", ROUTE)).toBe(false);
  expect(addressReaches("/v1/notes/", ROUTE)).toBe(false);
  expect(addressReaches(`/v1/no${ANY_TEXT}`, ROUTE)).toBe(true);
});
