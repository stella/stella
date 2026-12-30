import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";

import { chatRoute } from "@/api/handlers/chat/routes";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";

// timeout: real Better Auth sessions and PGlite queries run in-process.
setDefaultTimeout(120_000);

const WEB_SEARCH = { type: "web_search" } as const;
const ROUTE = "http://localhost/chat/agent-permissions";

beforeAll(async () => {
  await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

const unique = () => Bun.randomUUIDv7().replaceAll("-", "");

// The list declares a read, so it runs here with the database read only.
describe("the mounted list of agent permissions", () => {
  test("answers the member's own permissions and writes nothing", async () => {
    const owner = await createHumanSession({
      email: `permissions-owner-${unique()}@stella.dev`,
      orgName: `Permissions owner ${unique()}`,
      orgSlugPrefix: "permissions-owner",
    });
    const other = await createHumanSession({
      email: `permissions-other-${unique()}@stella.dev`,
      orgName: `Permissions other ${unique()}`,
      orgSlugPrefix: "permissions-other",
    });
    await using api = serveRoutesForTest(chatRoute);
    const request = async (cookie: string | undefined, init?: RequestInit) =>
      await api.fetch(
        new Request(ROUTE, {
          ...init,
          headers: {
            "content-type": "application/json",
            origin: "http://localhost:3000",
            ...(cookie === undefined ? {} : { cookie }),
          },
        }),
      );

    expect((await request(undefined)).status).toBe(401);

    const created = await request(owner.cookieHeader, {
      method: "POST",
      body: JSON.stringify({ harness: "antigravity", subject: WEB_SEARCH }),
    });
    expect(created.status, await created.clone().text()).toBe(200);
    const permission: unknown = await created.json();

    const own = await request(owner.cookieHeader);
    expect(own.status, await own.clone().text()).toBe(200);
    expect(await own.json()).toEqual({
      permissions: [permission],
      organizationLimit: "none",
    });

    const elsewhere = await request(other.cookieHeader);
    expect(elsewhere.status).toBe(200);
    expect(await elsewhere.json()).toEqual({
      permissions: [],
      organizationLimit: "none",
    });
  });
});
