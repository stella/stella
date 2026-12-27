import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { oauthConsent } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { disconnectOAuthConnectionForUser } from "@/api/lib/oauth-connections";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { getMcpResourceUrl } from "@/api/mcp/constants";
import { handleMcpHttpRequest } from "@/api/mcp/server";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  authorizeOAuthClient,
  consentAndExchange,
  consentOAuthClient,
  exchangeOAuthCode,
  OAUTH_CONSENT_PAGE_PATH,
  readSignedQuery,
  refreshOAuthGrant,
  registerOAuthClient,
  requestOAuthCodeExchange,
  requestOAuthConsent,
} from "@/api/tests/helpers/oauth-grant";
import type { RegisteredOAuthClient } from "@/api/tests/helpers/oauth-grant";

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

  test("asking for less in between hides no access from a narrower answer", async () => {
    const browser = await signedInMember();
    const client = await registerOAuthClient();
    // Without staying signed in, only the signed token holds the access.
    const read = ["stella:search", "stella:read"];
    const wide = [...read, WRITE_SCOPE];
    const connect = async (requested: string[], granted: string[]) => {
      const { codeVerifier, redirect } = await authorizeOAuthClient(
        browser,
        client,
        requested.join(" "),
        "consent",
      );
      const response = await requestOAuthCodeExchange({
        client,
        codeVerifier,
        redirect: await consentOAuthClient({
          browser,
          consentPage: redirect,
          scopes: granted,
        }),
      });
      return v.parse(refreshedSchema, await response.json());
    };
    const first = await connect(wide, wide);
    await connect(read, read);
    // Nothing was declined: the app keeps what it was given, and says so.
    expect((await createMatter(first.access_token)).error).toBeUndefined();
    expect(new Set((await consentInfo(browser, client)).heldScopes)).toEqual(
      new Set(wide),
    );

    await connect(wide, read);
    expect((await callCreateMatter(first.access_token)).status).toBe(401);
    expect(new Set((await consentInfo(browser, client)).heldScopes)).toEqual(
      new Set(read),
    );
  });

  test("declining something new leaves what the app had", async () => {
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
      scopes: REQUESTED_SCOPES,
    });
    const other = await authorizeOAuthClient(
      browser,
      client,
      [...READ_SCOPES, "stella:templates"].join(" "),
      "consent",
    );
    await consentAndExchange({
      browser,
      client,
      codeVerifier: other.codeVerifier,
      consentPage: other.redirect,
      scopes: READ_SCOPES,
    });
    expect((await createMatter(before.accessToken)).error).toBeUndefined();
    const refreshed = await refreshOAuthGrant({
      client,
      refreshToken: before.refreshToken,
    });
    expect(refreshed.status).toBe(200);
    expect(new Set((await consentInfo(browser, client)).heldScopes)).toEqual(
      new Set(REQUESTED_SCOPES),
    );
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

  test("the same narrower answer again leaves the app's other access alone", async () => {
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
        scopes: READ_SCOPES,
      });
    };
    const first = await connect();
    await connect();
    const refreshed = await refreshOAuthGrant({
      client,
      refreshToken: first.refreshToken,
    });
    expect(refreshed.status).toBe(200);
    expect(new Set((await consentInfo(browser, client)).heldScopes)).toEqual(
      new Set(READ_SCOPES),
    );
  });

  for (const { after, end } of [
    {
      after: "a narrower answer",
      end: async (browser: HumanBrowser, client: RegisteredOAuthClient) => {
        const { redirect } = await authorizeOAuthClient(
          browser,
          client,
          REQUESTED_SCOPES.join(" "),
          "consent",
        );
        await consentOAuthClient({
          browser,
          consentPage: redirect,
          scopes: READ_SCOPES,
        });
      },
    },
    {
      after: "a disconnect",
      end: async (_browser: HumanBrowser, client: RegisteredOAuthClient) => {
        const consent = (
          await rootDb
            .select({ id: oauthConsent.id, userId: oauthConsent.userId })
            .from(oauthConsent)
            .where(eq(oauthConsent.clientId, client.clientId))
        ).at(0);
        if (!consent?.userId) {
          panic("the app was not connected");
        }
        const ended = await disconnectOAuthConnectionForUser({
          consentId: consent.id,
          request: new Request("http://localhost/disconnect"),
          userId: brandPersistedUserId(consent.userId),
        });
        if (ended.isErr() || ended.value === null) {
          panic("the app was not disconnected");
        }
      },
    },
  ]) {
    for (const { resource, tokens } of [
      { resource: getMcpResourceUrl(), tokens: "signed" },
      { resource: null, tokens: "stored" },
    ]) {
      test(`a code from before ${after} gets no ${tokens} tokens`, async () => {
        const browser = await signedInMember();
        const client = await registerOAuthClient();
        const codeFor = async () => {
          const { codeVerifier, redirect } = await authorizeOAuthClient(
            browser,
            client,
            REQUESTED_SCOPES.join(" "),
            "consent",
            undefined,
            resource,
          );
          return {
            client,
            codeVerifier,
            redirect: await consentOAuthClient({
              browser,
              consentPage: redirect,
              scopes: REQUESTED_SCOPES,
            }),
            resource,
          };
        };
        // The same exchange works while the person still grants it.
        const current = await requestOAuthCodeExchange(await codeFor());
        expect(current.status).toBe(200);

        const earlier = await codeFor();
        await end(browser, client);
        const grantingSessions = async () =>
          await rootDb
            .select({ sessionId: oauthConsent.grantingSessionId })
            .from(oauthConsent)
            .where(eq(oauthConsent.clientId, client.clientId));
        const before = await grantingSessions();
        const response = await requestOAuthCodeExchange(earlier);
        expect(await grantingSessions()).toEqual(before);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "invalid_grant" });
      });
    }
  }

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

/** The callback Claude documents: only an app that returns there is verified. */
const VERIFIED_REDIRECT = "https://claude.ai/api/mcp/auth_callback";

const registerVerifiedClient = async () =>
  await registerOAuthClient(undefined, undefined, {
    redirectUri: VERIFIED_REDIRECT,
  });

/** Connects the app with an answer that names no permissions. */
const connectUnnamed = async ({
  browser,
  client,
  redirectUri,
  requested = REQUESTED_SCOPES,
}: {
  browser: HumanBrowser;
  client: RegisteredOAuthClient;
  redirectUri?: string;
  requested?: readonly string[];
}) => {
  const { codeVerifier, redirect } = await authorizeOAuthClient(
    browser,
    client,
    requested.join(" "),
    "consent",
    redirectUri,
  );
  return await consentAndExchange({
    browser,
    client,
    codeVerifier,
    consentPage: redirect,
    scopes: "unnamed",
    ...(redirectUri === undefined ? {} : { redirectUri }),
  });
};

const consentInfo = async (
  browser: HumanBrowser,
  client: RegisteredOAuthClient,
) => {
  const url = new URL(getAuthEndpointUrl("oauth2/consent-info"));
  url.searchParams.set("client_id", client.clientId);
  const response = await sendAuthRequest(
    getAuth(),
    new Request(url.href, { headers: { cookie: browser.cookieHeader() } }),
  );
  return v.parse(
    v.looseObject({
      client: v.looseObject({ type: v.string() }),
      heldScopes: v.array(v.string()),
    }),
    await response.json(),
  );
};

describe("an answer that names no permissions", () => {
  test("grants an unverified app no changes, whatever it calls itself", async () => {
    const browser = await signedInMember();
    const client = await registerOAuthClient(undefined, undefined, {
      clientName: "Claude",
    });
    expect((await consentInfo(browser, client)).client.type).toBe("unverified");
    const grant = await connectUnnamed({ browser, client });
    expect(new Set(grant.scope.split(" "))).toEqual(new Set(READ_SCOPES));
    await expectWriteRefused(grant.accessToken);
    // What it was given is what the next request finds, and no more.
    expect(new Set((await consentInfo(browser, client)).heldScopes)).toEqual(
      new Set(READ_SCOPES),
    );
  });

  test("grants a verified app everything it asked for", async () => {
    const browser = await signedInMember();
    const client = await registerVerifiedClient();
    expect((await consentInfo(browser, client)).client.type).toBe("verified");
    const grant = await connectUnnamed({
      browser,
      client,
      redirectUri: VERIFIED_REDIRECT,
    });
    expect(new Set(grant.scope.split(" "))).toEqual(new Set(REQUESTED_SCOPES));
    expect((await createMatter(grant.accessToken)).error).toBeUndefined();
  });

  test("gives a verified app nothing back that was left off", async () => {
    const browser = await signedInMember();
    const client = await registerVerifiedClient();
    const first = await authorizeOAuthClient(
      browser,
      client,
      REQUESTED_SCOPES.join(" "),
      "consent",
      VERIFIED_REDIRECT,
    );
    await consentAndExchange({
      browser,
      client,
      codeVerifier: first.codeVerifier,
      consentPage: first.redirect,
      redirectUri: VERIFIED_REDIRECT,
      scopes: READ_SCOPES,
    });
    const again = await connectUnnamed({
      browser,
      client,
      redirectUri: VERIFIED_REDIRECT,
    });
    expect(new Set(again.scope.split(" "))).toEqual(new Set(READ_SCOPES));
    await expectWriteRefused(again.accessToken);
  });

  test("an address that only resembles a documented one is unverified", async () => {
    const browser = await signedInMember();
    const client = await registerOAuthClient(undefined, undefined, {
      redirectUri: `${VERIFIED_REDIRECT}/other`,
    });
    expect((await consentInfo(browser, client)).client.type).toBe("unverified");
  });

  for (const requested of [WRITE_SCOPE, `offline_access ${WRITE_SCOPE}`]) {
    test(`an unverified app gets nothing by default for ${requested}`, async () => {
      const browser = await signedInMember();
      const client = await registerOAuthClient();
      const { redirect } = await authorizeOAuthClient(
        browser,
        client,
        requested,
      );
      const response = await requestOAuthConsent({
        browser,
        consentPage: redirect,
        scopes: "unnamed",
      });
      expect(response.status).toBe(400);
      expect((await consentInfo(browser, client)).heldScopes).toEqual([]);
    });
  }
  test("repeating the request does not add up to more", async () => {
    const browser = await signedInMember();
    const client = await registerOAuthClient();
    await connectUnnamed({ browser, client });
    const again = await connectUnnamed({ browser, client });
    expect(again.scope.split(" ")).not.toContain(WRITE_SCOPE);
    await expectWriteRefused(again.accessToken);
    // Without asking the person anew, the page cannot be passed over either.
    const { redirect } = await authorizeOAuthClient(
      browser,
      client,
      REQUESTED_SCOPES.join(" "),
    );
    expect(redirect.pathname).toBe(OAUTH_CONSENT_PAGE_PATH);
    const silent = await authorizeOAuthClient(
      browser,
      client,
      REQUESTED_SCOPES.join(" "),
      "none",
    );
    expect(silent.redirect.searchParams.get("error")).toBe("consent_required");
    expect(silent.redirect.searchParams.has("code")).toBe(false);
  });
});

describe("an unverified app that already has access", () => {
  /** The person switched changing on, as the page names it. */
  const connected = async () => {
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
      scopes: REQUESTED_SCOPES,
    });
    return { browser, client, grant };
  };

  test("the previous grant survives an unavailable audit log", async () => {
    const { browser, client, grant } = await connected();
    const { redirect } = await authorizeOAuthClient(
      browser,
      client,
      READ_SCOPES.join(" "),
      "consent",
    );
    const db = await initAgentAuthTestDb();
    await db.execute(sql`alter table audit_logs add constraint consent_audit_unavailable
      check (resource_type <> 'mcp_connection') not valid`);
    try {
      const response = await requestOAuthConsent({
        browser,
        consentPage: redirect,
        scopes: READ_SCOPES,
      });
      expect(response.ok).toBe(false);
    } finally {
      await db.execute(
        sql`alter table audit_logs drop constraint consent_audit_unavailable`,
      );
    }
    expect(new Set((await consentInfo(browser, client)).heldScopes)).toEqual(
      new Set(REQUESTED_SCOPES),
    );
    expect((await createMatter(grant.accessToken)).error).toBeUndefined();
  });

  test("renews with exactly what it was given", async () => {
    const { browser, client, grant } = await connected();
    const refreshed = v.parse(
      refreshedSchema,
      await (
        await refreshOAuthGrant({ client, refreshToken: grant.refreshToken })
      ).json(),
    );
    expect(new Set(refreshed.scope.split(" "))).toEqual(
      new Set(REQUESTED_SCOPES),
    );
    expect((await createMatter(refreshed.access_token)).error).toBeUndefined();

    // Asking for the same again needs no page and changes nothing.
    const { codeVerifier, redirect } = await authorizeOAuthClient(
      browser,
      client,
      REQUESTED_SCOPES.join(" "),
    );
    const silent = await exchangeOAuthCode({ client, codeVerifier, redirect });
    expect(new Set(silent.scope.split(" "))).toEqual(new Set(REQUESTED_SCOPES));

    // Nor does an answer that names nothing take it away.
    const answered = await connectUnnamed({ browser, client });
    expect(new Set(answered.scope.split(" "))).toEqual(
      new Set(REQUESTED_SCOPES),
    );
  });

  test.each(["stella:templates", "stella:documents_write"])(
    "asking for %s as well adds nothing and takes nothing away",
    async (more) => {
      const { browser, client, grant } = await connected();
      const wider = await connectUnnamed({
        browser,
        client,
        requested: [...REQUESTED_SCOPES, more],
      });
      expect(new Set(wider.scope.split(" "))).toEqual(
        new Set(REQUESTED_SCOPES),
      );
      const refreshed = await refreshOAuthGrant({
        client,
        refreshToken: grant.refreshToken,
      });
      expect(refreshed.status).toBe(200);
    },
  );

  test("a refusal grants nothing and leaves what it had", async () => {
    const { browser, client, grant } = await connected();
    const { redirect } = await authorizeOAuthClient(
      browser,
      client,
      [...REQUESTED_SCOPES, "stella:templates"].join(" "),
    );
    const response = await sendAuthRequest(
      getAuth(),
      new Request(getAuthEndpointUrl("oauth2/consent"), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: browser.cookieHeader(),
        },
        body: JSON.stringify({
          accept: false,
          oauth_query: readSignedQuery(redirect),
        }),
      }),
    );
    const { url } = v.parse(
      v.looseObject({ url: v.string() }),
      await response.json(),
    );
    const callback = new URL(url).searchParams;
    expect(callback.get("error")).toBe("access_denied");
    expect(callback.has("code")).toBe(false);
    expect(new Set((await consentInfo(browser, client)).heldScopes)).toEqual(
      new Set(REQUESTED_SCOPES),
    );
    expect((await createMatter(grant.accessToken)).error).toBeUndefined();
  });

  test("a refusal of a first request leaves no access at all", async () => {
    const browser = await signedInMember();
    const client = await registerOAuthClient();
    const { redirect } = await authorizeOAuthClient(
      browser,
      client,
      REQUESTED_SCOPES.join(" "),
    );
    await sendAuthRequest(
      getAuth(),
      new Request(getAuthEndpointUrl("oauth2/consent"), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: browser.cookieHeader(),
        },
        body: JSON.stringify({
          accept: false,
          oauth_query: readSignedQuery(redirect),
        }),
      }),
    );
    expect((await consentInfo(browser, client)).heldScopes).toEqual([]);
  });
});
