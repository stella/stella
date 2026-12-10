import { panic } from "better-result";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import * as v from "valibot";

import { IDEMPOTENCY_KEY_REUSED_CODE } from "@stll/api-contract";
import { DEFAULT_FILE_PROPERTY_NAME } from "@stll/api-contract/property-policy";

import { propertiesRoute } from "@/api/handlers/properties/routes";
import { workspacesRoute } from "@/api/handlers/workspaces/routes";
import { createHttpApp } from "@/api/http/app";
import { getAuth } from "@/api/lib/auth";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { MCP_DEFAULT_RESOURCE_SCOPES } from "@/api/mcp/constants";
import { resolveMcpSessionContext } from "@/api/mcp/context";
import { handleMcpToolCall } from "@/api/mcp/tools";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveForTest } from "@/api/tests/helpers/test-server";

// timeout: signing in and booting the auth database exceed the default budget.
setDefaultTimeout(120_000);
beforeAll(async () => {
  await initAgentAuthTestDb();
});
const server = serveForTest(
  createHttpApp({
    routes: [...workspacesRoute, ...propertiesRoute],
    middleware: [errorBoundary],
  }),
);
afterAll(async () => {
  await server.stop();
  await releaseAgentAuthTestDb();
});

const createdSchema = v.object({ id: v.pipe(v.string(), v.uuid()) });
const propertiesSchema = v.array(
  v.object({
    name: v.string(),
    content: v.object({ type: v.string() }),
  }),
);

const owner = async (): Promise<HumanBrowser> =>
  (
    await createHumanSession({
      email: `matter-defaults-${Bun.randomUUIDv7()}@stella.dev`,
      orgName: "Matter defaults",
      orgSlugPrefix: "matter-defaults",
    })
  ).browser;

const send = async (
  browser: HumanBrowser,
  method: "GET" | "PUT",
  path: string,
  { body, key }: { body?: unknown; key?: string } = {},
) =>
  await server.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        cookie: browser.cookieHeader(),
        "content-type": "application/json",
        ...(key === undefined ? {} : { "Idempotency-Key": key }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

const createOverHttp = async (
  browser: HumanBrowser,
  body: unknown,
  key?: string,
) => {
  const response = await send(browser, "PUT", "/workspaces", {
    body,
    ...(key === undefined ? {} : { key }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return v.parse(createdSchema, await response.json()).id;
};

const createOverMcp = async (
  browser: HumanBrowser,
  call:
    | {
        toolName: "write_capability";
        body: { name: string; filePropertyName?: string };
      }
    | { toolName: "save_matter"; name: string },
) => {
  const session = await getAuth().api.getSession({
    headers: browser.headers(),
    query: { disableCookieCache: true },
  });
  const organizationId =
    session?.session.activeOrganizationId ?? panic("no active organization");
  const context = await resolveMcpSessionContext(
    {
      userId: browser.userId,
      organizationId,
      scopes: [...MCP_DEFAULT_RESOURCE_SCOPES],
      credential: { type: "delegated_user" },
    },
    { request: new Request("http://localhost/mcp", { method: "POST" }) },
  );
  const result =
    call.toolName === "write_capability"
      ? await handleMcpToolCall({
          mode: "advanced",
          toolName: "write_capability",
          context,
          args: { capability: "matters.create", input: { body: call.body } },
        })
      : await handleMcpToolCall({
          mode: "advanced",
          toolName: "save_matter",
          context,
          args: { name: call.name },
        });
  const text = result.content.at(0);
  if (text?.type !== "text") {
    panic("MCP create must return text evidence");
  }
  expect(result.isError, text.text).not.toBe(true);
  const payload: unknown = JSON.parse(text.text);
  return v.parse(
    v.union([
      v.object({ result: createdSchema }),
      v.object({ matterId: v.string() }),
    ]),
    payload,
  );
};

/** The matter's columns as a fresh read over the API returns them. */
const fileColumnNames = async (browser: HumanBrowser, workspaceId: string) => {
  const response = await send(browser, "GET", `/properties/${workspaceId}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return v
    .parse(propertiesSchema, await response.json())
    .filter((property) => property.content.type === "file")
    .map(({ name }) => name);
};

test("HTTP creation mints the id and names the documents column by default", async () => {
  const browser = await owner();
  const defaulted = await createOverHttp(browser, { name: "Lease review" });
  expect(await fileColumnNames(browser, defaulted)).toEqual([
    DEFAULT_FILE_PROPERTY_NAME,
  ]);

  const named = await createOverHttp(browser, {
    name: "Supply dispute",
    filePropertyName: "Podklady",
  });
  expect(named).not.toBe(defaulted);
  expect(await fileColumnNames(browser, named)).toEqual(["Podklady"]);
});

const matterIds = async (browser: HumanBrowser) => {
  const response = await send(browser, "GET", "/workspaces");
  expect(response.status, await response.clone().text()).toBe(200);
  return v
    .parse(
      v.object({ workspaces: v.array(v.object({ id: v.string() })) }),
      await response.json(),
    )
    .workspaces.map(({ id }) => id);
};

test("HTTP creation refuses a caller-chosen id and creates nothing", async () => {
  const browser = await owner();
  const before = await matterIds(browser);
  const response = await send(browser, "PUT", "/workspaces", {
    body: { id: Bun.randomUUIDv7(), name: "Chosen id" },
  });
  // Validation names the unknown key rather than dropping it.
  expect(response.status).toBe(422);
  expect(await response.text()).toContain('"id"');
  expect(await matterIds(browser)).toEqual(before);
});

test("a retried HTTP creation under one key returns the same matter", async () => {
  const browser = await owner();
  const before = await matterIds(browser);
  const key = Bun.randomUUIDv7();
  const first = await createOverHttp(browser, { name: "Retried" }, key);
  const retried = await createOverHttp(browser, { name: "Retried" }, key);
  expect(retried).toBe(first);
  const after = await matterIds(browser);
  expect(after.toSorted()).toEqual([...before, first].toSorted());
  // The key names one request: another body under it is refused.
  const reused = await send(browser, "PUT", "/workspaces", {
    body: { name: "Edited" },
    key,
  });
  expect(reused.status).toBe(422);
  expect(await reused.json()).toMatchObject({
    code: IDEMPOTENCY_KEY_REUSED_CODE,
  });
  expect(await matterIds(browser)).toEqual(after);
});

test("the matters.create capability takes the server defaults and keeps explicit names", async () => {
  const browser = await owner();
  const defaulted = await createOverMcp(browser, {
    toolName: "write_capability",
    body: { name: "Capability matter" },
  });
  const defaultedId =
    "result" in defaulted ? defaulted.result.id : panic("capability result");
  expect(await fileColumnNames(browser, defaultedId)).toEqual([
    DEFAULT_FILE_PROPERTY_NAME,
  ]);

  const named = await createOverMcp(browser, {
    toolName: "write_capability",
    body: { name: "Named capability matter", filePropertyName: "Spis" },
  });
  const namedId =
    "result" in named ? named.result.id : panic("capability result");
  expect(await fileColumnNames(browser, namedId)).toEqual(["Spis"]);
});

test("save_matter creates through the same defaults", async () => {
  const browser = await owner();
  const created = await createOverMcp(browser, {
    toolName: "save_matter",
    name: "Curated matter",
  });
  const matterId =
    "matterId" in created ? created.matterId : panic("save_matter result");
  expect(await fileColumnNames(browser, matterId)).toEqual([
    DEFAULT_FILE_PROPERTY_NAME,
  ]);
});
