import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  censusRawJsonApiCalls,
  findRawJsonApiCalls,
} from "./web-raw-json-api-census";

test("rejects a raw JSON request to an apiUrl", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "raw-json-api-census-"));
  const fixture = path.join(directory, "raw-json.ts");
  await writeFile(
    fixture,
    `fetchWithTimeout(apiUrl("/example"), { body: JSON.stringify({ unsafe: true }), method: "POST" });`,
  );

  expect(await findRawJsonApiCalls([fixture], directory)).toEqual([
    'raw-json.ts#"/example"',
  ]);
  await rm(directory, { recursive: true });
});

test("rejects a raw JSON request through the web app's session sender", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "raw-json-api-census-"));
  const fixture = path.join(directory, "session.ts");
  await writeFile(
    fixture,
    `import { sessionFetch, sessionChangeFetch as change } from "@/lib/account/session-fetch";
    import { read } from "@/lib/other";
    sessionFetch(apiUrl("/session"), { body: JSON.stringify({ unsafe: true }) });
    change(apiUrl("/change"), { body: JSON.stringify({ unsafe: true }) });
    read(apiUrl("/other"), { body: JSON.stringify({ unsafe: true }) });`,
  );
  expect(await findRawJsonApiCalls([fixture], directory)).toEqual([
    'session.ts#"/change"',
    'session.ts#"/session"',
  ]);
  await rm(directory, { recursive: true });
});

test("rejects a pre-built JSON request body", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "raw-json-api-census-"));
  const fixture = path.join(directory, "prebuilt.ts");
  await writeFile(
    fixture,
    `const body = JSON.stringify({ unsafe: true });\nfetch(apiUrl("/prebuilt"), { body, method: "POST" });`,
  );
  expect(await findRawJsonApiCalls([fixture], directory)).toEqual([
    'prebuilt.ts#"/prebuilt"',
  ]);
  await rm(directory, { recursive: true });
});

test("rejects function-local and block-local JSON request bodies", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "raw-json-api-census-"));
  const fixture = path.join(directory, "local.ts");
  await writeFile(
    fixture,
    `async function save(data: unknown) {
      const body = JSON.stringify(data);
      await fetch(apiUrl("/function-local"), { body });
      {
        const blockBody = JSON.stringify(data);
        await fetch(apiUrl("/block-local"), { body: blockBody });
      }
    }`,
  );
  expect(await findRawJsonApiCalls([fixture], directory)).toEqual([
    'local.ts#"/block-local"',
    'local.ts#"/function-local"',
  ]);
  await rm(directory, { recursive: true });
});

test("does not resolve a parameter to a JSON binding in an outer scope", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "raw-json-api-census-"));
  const fixture = path.join(directory, "parameter.ts");
  await writeFile(
    fixture,
    `const body = JSON.stringify({ unsafe: true });
    async function save(body: FormData) {
      await fetch(apiUrl("/parameter"), { body });
    }`,
  );
  expect(await findRawJsonApiCalls([fixture], directory)).toEqual([]);
  await rm(directory, { recursive: true });
});

test("does not resolve destructured, defaulted, or rest parameters to outer bindings", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "raw-json-api-census-"));
  const fixture = path.join(directory, "parameter-patterns.ts");
  await writeFile(
    fixture,
    `const body = JSON.stringify({ unsafe: true });
    async function destructured({ request: { body } }: { request: { body: FormData } }) {
      await fetch(apiUrl("/destructured"), { body });
    }
    async function defaulted(body = new FormData()) {
      await fetch(apiUrl("/defaulted"), { body });
    }
    async function rest(...[body]: [FormData]) {
      await fetch(apiUrl("/rest"), { body });
    }`,
  );
  expect(await findRawJsonApiCalls([fixture], directory)).toEqual([]);
  await rm(directory, { recursive: true });
});

test("rejects a JSON body in a pre-built request options object", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "raw-json-api-census-"));
  const fixture = path.join(directory, "options.ts");
  await writeFile(
    fixture,
    `const init = { body: JSON.stringify({ unsafe: true }), method: "POST" };
    await fetch(apiUrl("/options"), init);`,
  );
  expect(await findRawJsonApiCalls([fixture], directory)).toEqual([
    'options.ts#"/options"',
  ]);
  await rm(directory, { recursive: true });
});

test("resolves pre-built request bodies where their options are declared", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "raw-json-api-census-"));
  const fixture = path.join(directory, "options-scope.ts");
  await writeFile(
    fixture,
    `const formBody = new FormData();
    const formInit = { body: formBody };
    const sendForm = () => {
      const formBody = JSON.stringify({ unsafe: true });
      fetch(apiUrl("/form"), formInit);
    };

    const jsonBody = JSON.stringify({ unsafe: true });
    const jsonInit = { body: jsonBody };
    const sendJson = () => {
      const jsonBody = new FormData();
      fetch(apiUrl("/json"), jsonInit);
    };

    function createSender() {
      const outerBody = JSON.stringify({ unsafe: true });
      const outerInit = { body: outerBody };
      return () => fetch(apiUrl("/outer"), outerInit);
    }

    void sendForm;
    void sendJson;
    void createSender;`,
  );
  expect(await findRawJsonApiCalls([fixture], directory)).toEqual([
    'options-scope.ts#"/json"',
    'options-scope.ts#"/outer"',
  ]);
  await rm(directory, { recursive: true });
});

test("reports an allowlisted call that no longer exists", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "raw-json-api-census-"));
  const fixture = path.join(directory, "empty.ts");
  await writeFile(fixture, "export {};\n");
  expect(
    await censusRawJsonApiCalls([fixture], directory, {
      'empty.ts#"/removed"': "Removed stream",
    }),
  ).toEqual({
    violations: [],
    staleAllowlist: ['empty.ts#"/removed"'],
  });
  await rm(directory, { recursive: true });
});
