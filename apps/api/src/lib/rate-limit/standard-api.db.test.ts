import {
  afterAll,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { routes } from "@/api/http/route";
import { getAuth } from "@/api/lib/auth";
import { defineEndpoint } from "@/api/lib/endpoints";
import { createStandardApiBudget } from "@/api/lib/rate-limit/standard-api";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import {
  createOrganization,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";

// Which budget a request spends, decided by the real auth server.

const testState = createTestState({ file: import.meta.path, config: env });
// timeout: each test drives sign-ins through the real auth stack on an
// in-process database.
setDefaultTimeout(120_000);

// Distinct numbers, so the answer's header names the budget it spent.
const ADDRESS_MAX = 300;
const USER_MAX = 200;

let server: ReturnType<typeof serveRoutesForTest>;

testState.beforeAll(async () => {
  testState.setConfig("RATE_LIMIT_API_API_MAX", ADDRESS_MAX);
  testState.setConfig("RATE_LIMIT_API_USER_MAX", USER_MAX);
  await initAgentAuthTestDb();
  server = serveRoutesForTest(
    routes(
      {
        "/public": {
          GET: defineEndpoint.public({ effect: "read" }, () => ({ ok: true })),
        },
        "/account": {
          GET: defineEndpoint.session({ effect: "read" }, () => ({ ok: true })),
        },
        "/member": {
          GET: defineEndpoint.member({ effect: "read" }, () => ({ ok: true })),
        },
      },
      { middleware: [createStandardApiBudget()] },
    ),
  );
});

afterAll(async () => {
  await server.stop();
  await releaseAgentAuthTestDb();
});

const spentBudget = async (cookie: string, path = "/public") => {
  const response = await server.fetch(
    new Request(`http://localhost${path}`, { headers: { cookie } }),
  );
  await response.text();
  return Number(response.headers.get("RateLimit-Limit"));
};

/** The jar without its signed snapshot, so the stored session is read. */
const withoutSnapshot = (cookie: string) =>
  cookie
    .split("; ")
    .filter((pair) => !pair.includes("session_data"))
    .join("; ");

describe("the standard API budget behind the real auth server", () => {
  test("a session spends its user's budget, with and without its snapshot", async () => {
    const person = await signInHuman(`budget-${unique()}@stella.dev`);

    expect(await spentBudget(person.cookieHeader())).toBe(USER_MAX);
    expect(await spentBudget(withoutSnapshot(person.cookieHeader()))).toBe(
      USER_MAX,
    );
  });

  test("a missing, invented, altered or ended session spends the address budget", async () => {
    const person = await signInHuman(`budget-${unique()}@stella.dev`);
    const stored = withoutSnapshot(person.cookieHeader());
    expect(await spentBudget(stored)).toBe(USER_MAX);

    expect(await spentBudget("")).toBe(ADDRESS_MAX);
    expect(await spentBudget("stella.session_token=unknown.signature")).toBe(
      ADDRESS_MAX,
    );
    expect(
      await spentBudget(stored.replace("session_token=", "session_token=x")),
    ).toBe(ADDRESS_MAX);

    await getAuth().api.signOut({ headers: person.headers() });
    expect(await spentBudget(stored)).toBe(ADDRESS_MAX);
  });

  test("the budget and the route's access check share one session lookup", async () => {
    const person = await signInHuman(`budget-${unique()}@stella.dev`);
    const organization = await createOrganization(person, "budget");
    await person.setActiveOrganization(organization.id);
    const cookie = withoutSnapshot(person.cookieHeader());
    const lookups = spyOn(getAuth().api, "getSession");
    try {
      for (const path of ["/account", "/member"]) {
        lookups.mockClear();
        expect(await spentBudget(cookie, path)).toBe(USER_MAX);
        expect(lookups).toHaveBeenCalledTimes(1);
      }
    } finally {
      lookups.mockRestore();
    }
  });
});
