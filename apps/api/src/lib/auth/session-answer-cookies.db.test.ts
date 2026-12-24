import { symmetricEncrypt } from "better-auth/crypto";
import { panic } from "better-result";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import { account, member, session, twoFactor } from "@/api/db/auth-schema";
import { env } from "@/api/env";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  addMember,
  createOrganization,
  sessionOf,
} from "@/api/tests/helpers/sso-identity-provider";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });
// timeout: each test drives email-code sign-ins and session changes through the
// real auth stack on an in-process database.
setDefaultTimeout(120_000);

const PASSWORD = "correct horse battery staple";
const SIGN_OUT_PATH = "/sign-out";

let testDb: TestDatabase;

testState.beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

type AuthRequestOptions = { method?: string; body?: object };

const authRequest = async (
  path: string,
  cookieHeader: string,
  { method, body }: AuthRequestOptions = {},
) =>
  await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl(path), {
      method: method ?? (body === undefined ? "GET" : "POST"),
      redirect: "manual",
      headers: {
        cookie: cookieHeader,
        "content-type": "application/json",
        origin: new URL(env.FRONTEND_URL).origin,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

/** A browser's cookies: each answer adds, replaces and clears them by name. */
const createCookieJar = (cookieHeader: string) => {
  const cookies = new Map(
    cookieHeader.split("; ").map((cookie) => {
      const at = cookie.indexOf("=");
      return [cookie.slice(0, at), cookie.slice(at + 1)] as const;
    }),
  );
  const sessionToken = () =>
    [...cookies].find(([name]) => name.endsWith("session_token"))?.[1];
  return {
    sessionToken,
    header: () =>
      [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
    receive: (response: Response) => {
      for (const setCookie of response.headers.getSetCookie()) {
        const pair = setCookie.split(";").at(0) ?? "";
        const at = pair.indexOf("=");
        if (/;\s*max-age=0\b/iu.test(setCookie)) {
          cookies.delete(pair.slice(0, at));
        } else {
          cookies.set(pair.slice(0, at), pair.slice(at + 1));
        }
      }
    },
  };
};

type CookieJar = ReturnType<typeof createCookieJar>;

/** The same cookies without the cached copy, so a read asks the database. */
const uncached = (cookieHeader: string) =>
  cookieHeader
    .split("; ")
    .filter((cookie) => !cookie.includes("session_data"))
    .join("; ");

const signIn = async (email = `cookies-${Bun.randomUUIDv7()}@stella.dev`) =>
  await signInHuman(email);

const addPassword = async (userId: HumanBrowser["userId"]) => {
  const { password } = await getAuth().$context;
  // The schema holds one password account at a time.
  await testDb.delete(account).where(eq(account.providerId, "credential"));
  await testDb.insert(account).values({
    id: Bun.randomUUIDv7(),
    accountId: userId,
    providerId: "credential",
    userId,
    password: await password.hash(PASSWORD),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
};

const changePassword = async (cookieHeader: string) =>
  await authRequest("change-password", cookieHeader, {
    body: {
      currentPassword: PASSWORD,
      newPassword: `${PASSWORD} again`,
      revokeOtherSessions: true,
    },
  });

const turnOnAuthenticator = async ({ userId, cookieHeader }: HumanBrowser) => {
  const secret = `cookies-${Bun.randomUUIDv7()}`;
  const key = (await getAuth().$context).secretConfig;
  await testDb.insert(twoFactor).values({
    id: Bun.randomUUIDv7(),
    userId,
    secret: await symmetricEncrypt({ key, data: secret }),
    backupCodes: await symmetricEncrypt({ key, data: "[]" }),
    verified: false,
  });
  const { code } = await getAuth().api.generateTOTP({ body: { secret } });
  return await authRequest("two-factor/verify-totp", cookieHeader(), {
    body: { code },
  });
};

/** Changes that give the browser making them a new session. */
const REPLACEMENTS: Record<
  string,
  (browser: HumanBrowser) => Promise<Response>
> = {
  "turning on an authenticator": turnOnAuthenticator,
  "changing the password": async ({ userId, cookieHeader }) => {
    await addPassword(userId);
    return await changePassword(cookieHeader());
  },
};

/** The library's types leave out that an endpoint only the server calls has no path. */
type AuthEndpoint = {
  path?: string;
  options: { method: string | readonly string[] };
};

/** Every mounted endpoint, read from the server itself. SCIM takes no cookies. */
const mountedEndpoints = () => {
  const endpoints: { path: string; method: string }[] = [];
  for (const endpoint of Object.values<AuthEndpoint>(getAuth().api)) {
    const { path, options } = endpoint;
    if (path === undefined || path.startsWith("/scim/")) {
      continue;
    }
    for (const method of [options.method].flat()) {
      endpoints.push({ path, method });
    }
  }
  return endpoints;
};

describe("a replaced session", () => {
  for (const [change, replace] of Object.entries(REPLACEMENTS)) {
    test(`no late answer takes the new session after ${change}`, async () => {
      const browser = await signIn();
      const earlier = browser.cookieHeader();
      const replaced = await replace(browser);
      expect(replaced.status).toBe(200);
      const jar = createCookieJar(earlier);
      jar.receive(replaced);
      const current = jar.sessionToken();
      expect(current).not.toBe(createCookieJar(earlier).sessionToken());

      const endpoints = mountedEndpoints();
      expect(endpoints.length).toBeGreaterThan(50);
      const taking = new Set<string>();
      for (const { path, method } of endpoints) {
        for (const sent of [earlier, uncached(earlier)]) {
          const late = createCookieJar(jar.header());
          late.receive(
            await authRequest(
              path.slice(1).replaceAll(/:[a-z_]+/giu, "unknown"),
              sent,
              method === "GET" ? { method } : { method, body: {} },
            ),
          );
          const read = await authRequest("get-session", late.header());
          if (
            late.sessionToken() !== current ||
            !(await read.text()).includes(browser.userId)
          ) {
            taking.add(path);
          }
        }
      }
      expect([...taking]).toEqual([SIGN_OUT_PATH]);
      expect((await sessionOf(jar.header()))?.user.id).toBe(browser.userId);
      expect(await sessionOf(uncached(earlier))).toBeNull();
    });
  }

  test("an organization switch survives late answers to the earlier cookies", async () => {
    const browser = await signIn();
    const first = await createOrganization(browser, "first");
    const second = await createOrganization(browser, "second");
    await browser.setActiveOrganization(first.id);
    const earlier = browser.cookieHeader();
    const jar = createCookieJar(earlier);
    jar.receive(
      await authRequest("organization/set-active", earlier, {
        body: { organizationId: second.id },
      }),
    );
    for (const path of ["list-sessions", "organization/list"]) {
      jar.receive(await authRequest(path, earlier));
      jar.receive(await authRequest(path, uncached(earlier)));
    }
    const current = await sessionOf(jar.header());
    expect(current?.session.activeOrganizationId).toBe(second.id);
  });
});

/** The browser holds no session, says so on every read, and can sign in. */
const expectSignedOut = async (jar: CookieJar, email: string) => {
  const sent = jar.header();
  for (let read = 0; read < 2; read += 1) {
    const answer = await authRequest(
      "get-session?disableCookieCache=true",
      jar.header(),
    );
    expect(await answer.json()).toBeNull();
    jar.receive(answer);
  }
  expect(await sessionOf(uncached(sent))).toBeNull();
  expect((await authRequest("get-session", jar.header())).status).toBe(200);
  expect(
    await (await authRequest("get-session", jar.header())).json(),
  ).toBeNull();
  expect((await authRequest("list-sessions", jar.header())).status).toBe(401);
  const again = createCookieJar(jar.header());
  const signedIn = await signIn(email);
  for (const cookie of signedIn.cookieHeader().split("; ")) {
    again.receive(new Response(null, { headers: { "set-cookie": cookie } }));
  }
  expect((await sessionOf(again.header()))?.user.id).toBe(signedIn.userId);
};

describe("an ended session", () => {
  test("signing out clears the browser's session", async () => {
    const browser = await signIn();
    const jar = createCookieJar(browser.cookieHeader());
    jar.receive(await authRequest("sign-out", jar.header(), { body: {} }));
    expect(jar.sessionToken()).toBeUndefined();
    await expectSignedOut(jar, browser.email);
  });

  test("signing out everywhere includes the browser that asks", async () => {
    const browser = await signIn();
    const jar = createCookieJar(browser.cookieHeader());
    const revoked = await authRequest("revoke-sessions", jar.header(), {
      body: {},
    });
    expect(revoked.status).toBe(200);
    jar.receive(revoked);
    await expectSignedOut(jar, browser.email);
  });

  const ENDINGS: Record<
    string,
    (actor: HumanBrowser, sessionId: string) => Promise<Response>
  > = {
    "revoking every session": async (actor) =>
      await authRequest("revoke-sessions", actor.cookieHeader(), { body: {} }),
    "revoking the other sessions": async (actor) =>
      await authRequest("revoke-other-sessions", actor.cookieHeader(), {
        body: {},
      }),
    "revoking one session": async (actor, sessionId) =>
      await authRequest("revoke-session-by-id", actor.cookieHeader(), {
        body: { sessionId },
      }),
    "a password change elsewhere": async (actor) => {
      await addPassword(actor.userId);
      return await changePassword(actor.cookieHeader());
    },
  };
  for (const [ending, end] of Object.entries(ENDINGS)) {
    test(`${ending} signs the other browser out`, async () => {
      const ended = await signIn();
      const actor = await signIn(ended.email);
      const current = await sessionOf(ended.cookieHeader());
      const answer = await end(
        actor,
        current?.session.id ?? panic("The browser is not signed in"),
      );
      expect(answer.status).toBe(200);
      await expectSignedOut(createCookieJar(ended.cookieHeader()), ended.email);
    });
  }

  test("an expired session's cookie is cleared", async () => {
    const browser = await signIn();
    const current = await sessionOf(browser.cookieHeader());
    await testDb
      .update(session)
      .set({ expiresAt: new Date(0) })
      .where(eq(session.id, current?.session.id ?? panic("No session")));
    const jar = createCookieJar(browser.cookieHeader());
    jar.receive(
      await authRequest("get-session?disableCookieCache=true", jar.header()),
    );
    expect(jar.sessionToken()).toBeUndefined();
    await expectSignedOut(jar, browser.email);
  });
});

describe("the cached session copy", () => {
  const cachedOrganization = async (jar: CookieJar) => {
    const cached = await getAuth().api.getSession({
      headers: new Headers({ cookie: jar.header() }),
    });
    return cached?.session.activeOrganizationId;
  };

  test("names no organization once its owner deleted it", async () => {
    const owner = await signIn();
    const organization = await createOrganization(owner, "deleted");
    await owner.setActiveOrganization(organization.id);
    const jar = createCookieJar(owner.cookieHeader());
    expect(await cachedOrganization(jar)).toBe(organization.id);
    const deleted = await authRequest("organization/delete", jar.header(), {
      body: { organizationId: organization.id },
    });
    expect(deleted.status).toBe(200);
    jar.receive(deleted);
    expect(await cachedOrganization(jar)).toBeNull();
    expect((await sessionOf(jar.header()))?.user.id).toBe(owner.userId);
  });

  test("ends with the membership it was made for", async () => {
    const owner = await signIn();
    const organization = await createOrganization(owner, "removed");
    await owner.setActiveOrganization(organization.id);
    const colleague = await signIn();
    await addMember(testDb, organization.id, colleague.userId);
    await colleague.setActiveOrganization(organization.id);
    const membership = await testDb.query.member.findFirst({
      where: {
        organizationId: { eq: organization.id },
        userId: { eq: colleague.userId },
      },
    });
    const removed = await authRequest(
      "organization/remove-member",
      owner.cookieHeader(),
      {
        body: {
          memberIdOrEmail: membership?.id ?? panic("No membership"),
          organizationId: organization.id,
        },
      },
    );
    expect(removed.status).toBe(200);
    expect(
      await testDb
        .select({ id: member.id })
        .from(member)
        .where(
          and(
            eq(member.organizationId, organization.id),
            eq(member.userId, colleague.userId),
          ),
        ),
    ).toEqual([]);
    await expectSignedOut(
      createCookieJar(colleague.cookieHeader()),
      colleague.email,
    );
  });
});
