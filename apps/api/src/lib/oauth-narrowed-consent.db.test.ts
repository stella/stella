import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import * as v from "valibot";

import { getAuth } from "@/api/lib/auth";
import { handleMcpHttpRequest } from "@/api/mcp/server";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  authorizeOAuthClient,
  consentAndExchange,
  OAUTH_CONSENT_PAGE_PATH,
  refreshOAuthGrant,
  registerOAuthClient,
  requestOAuthConsent,
} from "@/api/tests/helpers/oauth-grant";

// A person may leave out some of what an app asks for on the consent page.
// These grants come from the real provider, and the calls run through the MCP
// server's own request handler, so what was left out is refused where it
// counts: at the tool.

// timeout: real sign-ins, OAuth grants and MCP requests on an in-process database.
setDefaultTimeout(120_000);

const WRITE_SCOPE = "stella:matters_write";
const READ_SCOPES = ["stella:search", "stella:read", "offline_access"];
const REQUESTED_SCOPES = [...READ_SCOPES, WRITE_SCOPE];

beforeAll(async () => {
  await initAgentAuthTestDb();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

const signedInMember = async () => {
  const browser = await signInHuman(
    `narrowed-consent-${Bun.randomUUIDv7()}@example.test`,
  );
  const organization = await getAuth().api.createOrganization({
    body: {
      name: "Narrowed consent",
      slug: `narrowed-consent-${Bun.randomUUIDv7()}`,
    },
    headers: browser.headers(),
  });
  await browser.setActiveOrganization(organization.id);
  return browser;
};

const toolAnswerSchema = v.looseObject({
  result: v.looseObject({
    isError: v.optional(v.boolean()),
    content: v.array(v.looseObject({ text: v.optional(v.string()) })),
    _meta: v.optional(v.record(v.string(), v.unknown())),
  }),
});
const toolErrorSchema = v.looseObject({
  error: v.optional(
    v.looseObject({ code: v.string(), hint: v.optional(v.string()) }),
  ),
});

const callCreateMatter = async (accessToken: string) =>
  await handleMcpHttpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "save_matter", arguments: { name: "Riverside lease" } },
      }),
    }),
    { mode: "default" },
  );

const createMatter = async (accessToken: string) => {
  const response = await callCreateMatter(accessToken);
  expect(response.status).toBe(200);
  const { result } = v.parse(toolAnswerSchema, await response.json());
  const text = result.content.at(0)?.text ?? panic("the tool said nothing");
  return {
    error: v.parse(toolErrorSchema, JSON.parse(text)).error,
    challenge: result._meta?.["mcp/www_authenticate"],
  };
};

const expectWriteRefused = async (accessToken: string) => {
  const { challenge, error } = await createMatter(accessToken);
  expect(error?.code).toBe("missing_scope");
  expect(error?.hint).toContain(WRITE_SCOPE);
  // What a host reads to offer the person the consent page again.
  expect(challenge).toEqual([expect.stringContaining("insufficient_scope")]);
};

const refreshedSchema = v.looseObject({
  access_token: v.string(),
  scope: v.string(),
});

describe("consent to less than an app asks for", () => {
  test("a write left out is refused at the tool, also after a refresh", async () => {
    const browser = await signedInMember();
    const client = await registerOAuthClient();
    const { codeVerifier, redirect } = await authorizeOAuthClient(
      browser,
      client,
      REQUESTED_SCOPES.join(" "),
    );
    const grant = await consentAndExchange({
      browser,
      client,
      codeVerifier,
      consentPage: redirect,
      scopes: READ_SCOPES,
    });
    expect(new Set(grant.scope.split(" "))).toEqual(new Set(READ_SCOPES));
    await expectWriteRefused(grant.accessToken);

    const widened = await refreshOAuthGrant({
      client,
      refreshToken: grant.refreshToken,
      scope: REQUESTED_SCOPES.join(" "),
    });
    expect(widened.status).toBe(400);
    expect(await widened.json()).toMatchObject({ error: "invalid_scope" });

    const response = await refreshOAuthGrant({
      client,
      refreshToken: grant.refreshToken,
    });
    const refreshed = v.parse(refreshedSchema, await response.json());
    expect(refreshed.scope.split(" ")).not.toContain(WRITE_SCOPE);
    await expectWriteRefused(refreshed.access_token);
  });

  test("the app asks again and the person can grant it then", async () => {
    const browser = await signedInMember();
    const client = await registerOAuthClient();
    const first = await authorizeOAuthClient(
      browser,
      client,
      REQUESTED_SCOPES.join(" "),
    );
    await consentAndExchange({
      browser,
      client,
      codeVerifier: first.codeVerifier,
      consentPage: first.redirect,
      scopes: READ_SCOPES,
    });

    const again = await authorizeOAuthClient(
      browser,
      client,
      REQUESTED_SCOPES.join(" "),
    );
    // The earlier, narrower answer does not stand in for this one.
    expect(again.redirect.pathname).toBe(OAUTH_CONSENT_PAGE_PATH);
    const grant = await consentAndExchange({
      browser,
      client,
      codeVerifier: again.codeVerifier,
      consentPage: again.redirect,
    });
    expect(grant.scope.split(" ")).toContain(WRITE_SCOPE);
    expect((await createMatter(grant.accessToken)).error).toBeUndefined();
  });

  test("the narrower answer ends the wider access the app had", async () => {
    const browser = await signedInMember();
    const client = await registerOAuthClient();
    const wide = await authorizeOAuthClient(
      browser,
      client,
      REQUESTED_SCOPES.join(" "),
    );
    const before = await consentAndExchange({
      browser,
      client,
      codeVerifier: wide.codeVerifier,
      consentPage: wide.redirect,
    });
    expect((await createMatter(before.accessToken)).error).toBeUndefined();

    const again = await authorizeOAuthClient(
      browser,
      client,
      REQUESTED_SCOPES.join(" "),
      "consent",
    );
    const after = await consentAndExchange({
      browser,
      client,
      codeVerifier: again.codeVerifier,
      consentPage: again.redirect,
      scopes: READ_SCOPES,
    });

    const refreshed = await refreshOAuthGrant({
      client,
      refreshToken: before.refreshToken,
    });
    expect(refreshed.status).toBe(400);
    expect(await refreshed.json()).toMatchObject({ error: "invalid_grant" });
    expect((await callCreateMatter(before.accessToken)).status).toBe(401);
    // The new connection works, and only as far as the answer went.
    await expectWriteRefused(after.accessToken);
    const kept = await refreshOAuthGrant({
      client,
      refreshToken: after.refreshToken,
    });
    expect(kept.status).toBe(200);
  });

  test("the same answer in full leaves the app's other access alone", async () => {
    const browser = await signedInMember();
    const client = await registerOAuthClient();
    const connect = async () => {
      const { codeVerifier, redirect } = await authorizeOAuthClient(
        browser,
        client,
        REQUESTED_SCOPES.join(" "),
        "consent",
      );
      return await consentAndExchange({
        browser,
        client,
        codeVerifier,
        consentPage: redirect,
        scopes: REQUESTED_SCOPES,
      });
    };
    const first = await connect();
    await connect();
    const refreshed = await refreshOAuthGrant({
      client,
      refreshToken: first.refreshToken,
    });
    expect(refreshed.status).toBe(200);
  });

  test("the answer cannot add what the app did not ask for", async () => {
    const browser = await signedInMember();
    const client = await registerOAuthClient();
    const { redirect } = await authorizeOAuthClient(
      browser,
      client,
      READ_SCOPES.join(" "),
    );
    const response = await requestOAuthConsent({
      browser,
      consentPage: redirect,
      scopes: REQUESTED_SCOPES,
    });
    expect(response.status).toBe(400);
  });
});
