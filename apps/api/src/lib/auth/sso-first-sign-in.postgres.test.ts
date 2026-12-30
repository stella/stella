import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import { organizationCreateOutputSchema } from "@stll/api-contract/organization-create";
import { PROFESSIONAL_USE_STATEMENT_VERSION } from "@stll/api-contract/professional-use";

import {
  account,
  member,
  oauthClient,
  oauthConsent,
  session,
  ssoProvider,
  user,
} from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { workspaceMembers, workspaces } from "@/api/db/schema";
import { env } from "@/api/env";
import { chatRoute } from "@/api/handlers/chat/routes";
import { meRoute } from "@/api/handlers/me/routes";
import { organizationsRoute } from "@/api/handlers/organizations/routes";
import { workspaceEventsRoute } from "@/api/handlers/workspaces/events";
import { workspacesRoute } from "@/api/handlers/workspaces/routes";
import { createHttpApp } from "@/api/http/app";
import {
  getAuth,
  realtimeAuthorizers,
  resolveMemberAuthorization,
} from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { sessionScope } from "@/api/lib/auth/session-scope";
import { readLiveSseSessions } from "@/api/lib/auth/sse-session-liveness";
import { createSafeId } from "@/api/lib/branded-types";
import {
  sessionScopeAllowsOrganization,
  sessionScopeColumns,
} from "@/api/lib/db/sso-access";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import {
  sseResponse,
  startSse,
  stopSse,
  sweepBoundStreams,
} from "@/api/lib/sse";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  authorizeOAuthClient,
  consentOAuthClient,
  continueOAuthClient,
  OAUTH_ORGANIZATION_PAGE_PATH,
  readSignedQuery,
  registerOAuthClient,
  requestOAuthCodeExchange,
} from "@/api/tests/helpers/oauth-grant";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  createIdentityProvider,
  createOrganization,
  fixtureOidcConfig,
  holdVerifiedDomain,
  IDP_ORIGIN,
  sessionOf,
  signedInBrowser,
  signInWithSso,
  unique,
  verifiedClaims,
} from "@/api/tests/helpers/sso-identity-provider";
import { serveForTest } from "@/api/tests/helpers/test-server";

// timeout: one email-code sign-in and one SSO sign-in through the real auth
// stack against Postgres.
setDefaultTimeout(120_000);

const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!runPostgres || !process.env["DATABASE_URL"]) {
  describe.skip("organization SSO first sign-in (postgres)", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {});
  });
} else {
  describe("organization SSO first sign-in (postgres)", () => {
    test("returning through a company and independently gives the same member different organization choices", async () => {
      const owner = await signInHuman(`owner-${unique()}@stella.dev`);
      const first = await createOrganization(owner, "linden");
      const second = await createOrganization(owner, "birch");
      const ids = [first.id, second.id];
      try {
        const domain = `linden-${unique()}.test`;
        const providerId = `sso_${unique()}`;
        await rootDb.insert(ssoProvider).values({
          id: Bun.randomUUIDv7(),
          providerId,
          organizationId: first.id,
          issuer: IDP_ORIGIN,
          domain,
          oidcConfig: fixtureOidcConfig(),
        });
        await holdVerifiedDomain(rootDb, first.id, domain);
        const email = `member-${unique()}@${domain}`;
        const issuer = await createIdentityProvider();
        const claims = verifiedClaims(unique(), email);
        const initial = await signInWithSso(issuer, providerId, claims);
        const person = initial.userId ?? panic("Expected company registration");
        const independent = await signInHuman(email);
        expect(independent.userId).toBe(person);
        await rootDb
          .insert(member)
          .values(
            ids.map((organizationId) => ({
              id: Bun.randomUUIDv7(),
              organizationId,
              userId: person,
              role: "member" as const,
              createdAt: new Date(0),
            })),
          )
          .onConflictDoNothing();
        const returning = await signInWithSso(issuer, providerId, claims);
        expect(returning.userId).toBe(person);
        const choices = async (browser: { headers: () => Headers }) => {
          const response = await sendAuthRequest(
            getAuth(),
            new Request(getAuthEndpointUrl("organization/list"), {
              headers: browser.headers(),
            }),
          );
          expect(response.status).toBe(200);
          return v
            .parse(v.array(v.object({ id: v.string() })), await response.json())
            .map(({ id }) => id)
            .toSorted();
        };
        const activate = async (organizationId: string) =>
          await returning.send(
            new Request(getAuthEndpointUrl("organization/set-active"), {
              method: "POST",
              headers: {
                "content-type": "application/json",
                origin: new URL(env.FRONTEND_URL).origin,
              },
              body: JSON.stringify({ organizationId }),
            }),
          );
        await independent.setActiveOrganization(second.id);
        expect(await choices(independent)).toEqual(ids.toSorted());
        expect((await activate(first.id)).status).toBe(200);
        const listed = await choices(returning);
        const switched = await activate(second.id);
        const current =
          (await sessionOf(returning.cookieHeader())) ??
          panic("Expected company session");
        const stored = await rootDb
          .select({ active: session.activeOrganizationId })
          .from(session)
          .where(eq(session.id, current.session.id));

        // A returning browser can have a selection saved before the change.
        await rootDb
          .update(session)
          .set({ activeOrganizationId: second.id })
          .where(eq(session.id, current.session.id));
        const workspaceId = createSafeId<"workspace">();
        await rootDb.insert(workspaces).values({
          id: workspaceId,
          organizationId: brandPersistedOrganizationId(second.id),
          name: "Birch matter",
          reference: "B-1",
          status: "active",
        });
        await rootDb.insert(workspaceMembers).values({
          id: createSafeId<"workspaceMember">(),
          workspaceId,
          userId: person,
        });
        startSse(realtimeAuthorizers);
        const server = serveForTest(
          createHttpApp({
            routes: [
              ...chatRoute,
              ...meRoute,
              ...organizationsRoute,
              ...workspaceEventsRoute,
              ...workspacesRoute,
            ],
            middleware: [errorBoundary],
          }),
        );
        try {
          // The company's callback created the account before the person
          // saw the statement for the first time.
          const acceptance = await server.fetch(
            "http://localhost/me/professional-use",
            {
              method: "POST",
              headers: {
                cookie: independent.cookieHeader(),
                "content-type": "application/json",
              },
              body: JSON.stringify({
                statementVersion: PROFESSIONAL_USE_STATEMENT_VERSION,
              }),
            },
          );
          expect(acceptance.status, await acceptance.clone().text()).toBe(200);
          const read = async (cookie: string) => {
            const url = `http://localhost/workspaces/${workspaceId}`;
            const headers = { cookie };
            const matter = await server.fetch(url, { headers });
            if (cookie === independent.cookieHeader()) {
              expect(matter.status, await matter.clone().text()).toBe(200);
            }
            const chat = await server.fetch(
              `http://localhost/chat/threads?workspaceId=${workspaceId}`,
              { headers },
            );
            const events = await server.fetch(`${url}/events`, { headers });
            if (events.ok) {
              await events.body?.cancel();
            }
            for (const response of [matter, chat, events]) {
              if (response.status === 403) {
                expect(await response.json()).toMatchObject({
                  code: "organization_sign_in_required",
                });
              }
            }
            return {
              chat: chat.status,
              matter: matter.status,
              stream: events.status,
            };
          };
          expect(await read(independent.cookieHeader())).toEqual({
            chat: 200,
            matter: 200,
            stream: 200,
          });
          const direct =
            (await sessionOf(independent.cookieHeader())) ??
            panic("Expected independent session");
          const lookup = async (target?: typeof workspaceId) =>
            await resolveMemberAuthorization(
              {
                userId: person,
                organizationId: brandPersistedOrganizationId(second.id),
                workspaceId: target,
                authentication: {
                  kind: "browser_session",
                  sessionId: direct.session.id,
                },
              },
              rootDb,
            );
          expect(await lookup()).not.toBeNull();
          expect(await lookup(workspaceId)).not.toBeNull();
          await rootDb
            .update(session)
            .set({ expiresAt: new Date(0) })
            .where(eq(session.id, direct.session.id));
          expect(await lookup()).toBeNull();
          expect(await lookup(workspaceId)).toBeNull();
          const company = await read(
            returning
              .cookieHeader()
              .split("; ")
              .filter((pair) => !pair.includes("session_data"))
              .join("; "),
          );
          await returning.setActiveOrganization(first.id);
          const created = await server.fetch("http://localhost/organizations", {
            method: "POST",
            headers: {
              cookie: returning.cookieHeader(),
              "content-type": "application/json",
              origin: "http://localhost:3000",
              "Idempotency-Key": Bun.randomUUIDv7(),
              [CAPABILITY_REQUEST_HEADER]: "organizations.create",
            },
            body: JSON.stringify({ name: "Maple" }),
          });
          expect(created.status, await created.clone().text()).toBe(200);
          const maple = v.parse(
            organizationCreateOutputSchema,
            await created.json(),
          );
          ids.push(maple.organizationId);
          expect(await choices(returning)).toEqual([first.id]);
          expect(
            await rootDb
              .select({ active: session.activeOrganizationId })
              .from(session)
              .where(eq(session.id, current.session.id)),
          ).toEqual([{ active: first.id }]);
          const again = await signInHuman(email);
          await again.setActiveOrganization(maple.organizationId);
          expect(
            (await sessionOf(again.cookieHeader()))?.session
              .activeOrganizationId,
          ).toBe(maple.organizationId);
          const client = await registerOAuthClient();
          const browser = signedInBrowser(returning);
          const { redirect, codeVerifier } = await authorizeOAuthClient(
            browser,
            client,
          );
          const code = await consentOAuthClient({
            browser,
            consentPage:
              redirect.pathname === OAUTH_ORGANIZATION_PAGE_PATH
                ? await continueOAuthClient({
                    browser,
                    signedQuery: readSignedQuery(redirect),
                  })
                : redirect,
          });
          await rootDb
            .delete(ssoProvider)
            .where(eq(ssoProvider.providerId, providerId));
          const grant = await requestOAuthCodeExchange({
            client,
            codeVerifier,
            redirect: code,
          });
          expect({
            listed,
            switchStatus: switched.status,
            stored,
            company,
            grant: grant.status,
          }).toEqual({
            listed: [first.id],
            switchStatus: 403,
            stored: [{ active: first.id }],
            company: { chat: 403, matter: 403, stream: 403 },
            grant: 400,
          });
        } finally {
          await server.stop();
          stopSse();
        }
      } finally {
        await deleteOrganizationsForTest(rootDb, ids);
      }
    });

    test("stored session origins and SQL agree on both organizations throughout provider and consent changes", async () => {
      const owner = await signInHuman(`owner-${unique()}@stella.dev`);
      const first = await createOrganization(owner, "aspen");
      const second = await createOrganization(owner, "elm");
      const ids = [first.id, second.id];
      const clientId = Bun.randomUUIDv7();
      const userId = owner.userId;
      try {
        const provider = {
          id: Bun.randomUUIDv7(),
          providerId: `sso_${unique()}`,
          organizationId: first.id,
          issuer: IDP_ORIGIN,
          domain: `aspen-${unique()}.test`,
          oidcConfig: fixtureOidcConfig(),
        };
        await rootDb.insert(ssoProvider).values(provider);
        await rootDb.insert(oauthClient).values({
          id: clientId,
          clientId,
          name: "Aspen Reader",
          redirectUris: [],
        });
        const consentId = Bun.randomUUIDv7();
        await rootDb.insert(oauthConsent).values({
          id: consentId,
          clientId,
          userId,
          referenceId: second.id,
          scopes: ["openid"],
        });
        const direct = Bun.randomUUIDv7();
        const company = Bun.randomUUIDv7();
        const handoff = Bun.randomUUIDv7();
        const both = Bun.randomUUIDv7();
        const origins = [
          { id: direct, ssoProviderId: null, originConsentId: null },
          { id: company, ssoProviderId: provider.id, originConsentId: null },
          { id: handoff, ssoProviderId: null, originConsentId: consentId },
          { id: both, ssoProviderId: provider.id, originConsentId: consentId },
        ];
        await rootDb.insert(session).values(
          origins.map((origin) => ({
            ...origin,
            userId,
            token: Bun.randomUUIDv7(),
            updatedAt: new Date(0),
            expiresAt: new Date("2100-01-01"),
          })),
        );
        const read = async () => {
          const rows = await rootDb
            .select({
              id: session.id,
              ...sessionScopeColumns,
              first: sessionScopeAllowsOrganization(
                brandPersistedOrganizationId(first.id),
              ),
              second: sessionScopeAllowsOrganization(
                brandPersistedOrganizationId(second.id),
              ),
            })
            .from(session)
            .where(
              inArray(
                session.id,
                origins.map(({ id }) => id),
              ),
            );
          return Object.fromEntries(
            rows.map((row) => [
              row.id,
              {
                scope: sessionScope(row),
                first: row.first,
                second: row.second,
              },
            ]),
          );
        };
        const independent = {
          scope: { kind: "independent" },
          first: true,
          second: true,
        } as const;
        const unavailable = {
          scope: { kind: "unavailable" },
          first: false,
          second: false,
        } as const;
        const bound = {
          scope: { kind: "company", organizationId: first.id },
          first: true,
          second: false,
        } as const;
        const delegated = {
          scope: { kind: "handoff", organizationId: second.id },
          first: false,
          second: true,
        } as const;
        const withoutLink = {
          [direct]: independent,
          [company]: unavailable,
          [handoff]: delegated,
          [both]: unavailable,
        };
        expect(await read(), "missing link").toEqual(withoutLink);
        const other = await signInHuman(`partner-${unique()}@stella.dev`);
        const linkId = Bun.randomUUIDv7();
        await rootDb.insert(account).values({
          id: linkId,
          providerId: provider.providerId,
          ssoProviderId: provider.id,
          userId: other.userId,
          accountId: unique(),
          updatedAt: new Date(0),
        });
        expect(await read(), "link belongs to another member").toEqual(
          withoutLink,
        );
        await rootDb
          .update(account)
          .set({ userId, providerId: `sso_${unique()}` })
          .where(eq(account.id, linkId));
        expect(await read(), "different provider identifier").toEqual(
          withoutLink,
        );
        await rootDb
          .update(account)
          .set({ providerId: provider.providerId })
          .where(eq(account.id, linkId));
        expect(await read(), "both sources live").toEqual({
          ...withoutLink,
          [company]: bound,
        });
        const liveStreams = async () =>
          await readLiveSseSessions(
            rootDb,
            [company, handoff].map((sessionId) => ({
              sessionId,
              userId: brandPersistedUserId(userId),
            })),
          );
        expect(await liveStreams()).toEqual(new Set([company, handoff]));
        // Give the planner selective lookups without changing any planner settings.
        const seed = Bun.randomUUIDv7();
        try {
          await rootDb.execute(sql`
            insert into ${user} (id, name, email, updated_at)
            select ${seed} || n, 'Reader', ${seed} || n || '@example.test', now()
            from generate_series(1, 2048) n
          `);
          await rootDb.execute(sql`
            insert into ${ssoProvider} (id, provider_id, organization_id, issuer, domain, oidc_config)
            select ${seed} || n, 'sso_' || ${seed} || n, ${second.id}, issuer, domain, oidc_config
            from ${ssoProvider} cross join generate_series(1, 2048) n where id = ${provider.id}
          `);
          await rootDb.execute(sql`
            insert into ${account} (id, account_id, provider_id, user_id, updated_at, sso_provider_id)
            select ${seed} || n, ${seed} || n, 'sso_' || ${seed} || n, ${seed} || n, now(), ${seed} || n
            from generate_series(1, 2048) n
          `);
          await rootDb.execute(sql`analyze ${account}, ${ssoProvider}`);
          const query = rootDb
            .select(sessionScopeColumns)
            .from(session)
            .where(eq(session.id, company));
          const plan = await rootDb.execute<{ "QUERY PLAN": string }>(
            sql`explain (analyze, buffers) ${query.getSQL()}`,
          );
          const lines = plan.map((row) => row["QUERY PLAN"]).join("\n");
          expect(lines).toMatch(
            /Index (?:Only )?Scan using \S+ on sso_provider .*loops=1/u,
          );
          expect(lines).toMatch(
            /Index (?:Only )?Scan using \S+ on account .*loops=1/u,
          );
        } finally {
          await rootDb.execute(sql`delete from ${user} where id in (
            select ${seed} || n from generate_series(1, 2048) n
          )`);
        }
        const openEvents = (sessionId: string) => {
          const stream = new TransformStream<Uint8Array, Uint8Array>();
          const writer = stream.writable.getWriter();
          const reader =
            sseResponse(stream.readable, {
              kind: "session",
              sessionId,
              userId: brandPersistedUserId(userId),
            }).body?.getReader() ?? panic("Expected event stream");
          return {
            reader,
            deliver: async () => {
              const event = new TextEncoder().encode("data: updated\n\n");
              const [, seen] = await Promise.all([
                writer.write(event),
                reader.read(),
              ]);
              expect(seen.value).toEqual(event);
            },
          };
        };
        const checkSweep = async (change: () => Promise<void>) => {
          const boundEvents = openEvents(company);
          const independentEvents = openEvents(direct);
          const sweep = async () =>
            await sweepBoundStreams(
              async (sessions) => await readLiveSseSessions(rootDb, sessions),
            );
          try {
            await sweep();
            await boundEvents.deliver();
            await independentEvents.deliver();
            await change();
            await sweep();
            expect((await boundEvents.reader.read()).done).toBe(true);
            await independentEvents.deliver();
          } finally {
            await Promise.all([
              boundEvents.reader.cancel(),
              independentEvents.reader.cancel(),
            ]);
          }
        };
        await rootDb.insert(member).values({
          id: Bun.randomUUIDv7(),
          organizationId: first.id,
          userId: other.userId,
          role: "owner",
          createdAt: new Date(0),
        });
        await checkSweep(async () => {
          const removed = await rootDb
            .delete(member)
            .where(
              and(
                eq(member.organizationId, first.id),
                eq(member.userId, userId),
              ),
            )
            .returning();
          expect(removed).toHaveLength(1);
        });
        await rootDb.insert(member).values({
          id: Bun.randomUUIDv7(),
          organizationId: first.id,
          userId,
          role: "owner",
          createdAt: new Date(0),
        });
        await checkSweep(async () => {
          await rootDb
            .delete(ssoProvider)
            .where(eq(ssoProvider.id, provider.id));
        });
        expect(await read(), "deleted generation").toEqual(withoutLink);
        await rootDb
          .insert(ssoProvider)
          .values({ ...provider, id: Bun.randomUUIDv7() });
        expect(await read(), "replacement generation").toEqual(withoutLink);
        expect(await liveStreams()).toEqual(new Set([handoff]));
        const withoutConsent = { ...withoutLink, [handoff]: unavailable };
        await rootDb
          .update(oauthConsent)
          .set({ userId: other.userId })
          .where(eq(oauthConsent.id, consentId));
        expect(await read(), "consent belongs to another member").toEqual(
          withoutConsent,
        );
        expect(await liveStreams()).toEqual(new Set());
        await rootDb
          .update(oauthConsent)
          .set({ userId, referenceId: null })
          .where(eq(oauthConsent.id, consentId));
        expect(await read(), "consent without an organization").toEqual(
          withoutConsent,
        );
        await rootDb
          .delete(oauthClient)
          .where(eq(oauthClient.clientId, clientId));
        expect(
          await read(),
          "consent deletion cascades to its sessions",
        ).toEqual({ [direct]: independent, [company]: unavailable });
      } finally {
        await rootDb
          .delete(oauthClient)
          .where(eq(oauthClient.clientId, clientId));
        await deleteOrganizationsForTest(rootDb, ids);
      }
    });

    // The callback writes the user, the account and the session in one
    // transaction. The session's linked-account check reads on the pooled
    // owner connection, which sees that account only once the transaction
    // has committed; an in-process database shares one connection and would
    // see it either way.
    test("a new identity's first sign-in keeps the session its callback created", async () => {
      const owner = await signInHuman(`sso-pg-owner-${unique()}@stella.dev`);
      const organization = await createOrganization(owner, "pg-first");
      const domain = `pg-first-${unique()}.test`;
      const provider = {
        id: Bun.randomUUIDv7(),
        providerId: `sso_${unique()}`,
      };
      try {
        await rootDb.insert(ssoProvider).values({
          ...provider,
          organizationId: organization.id,
          issuer: IDP_ORIGIN,
          domain,
          oidcConfig: fixtureOidcConfig(),
        });
        await holdVerifiedDomain(rootDb, organization.id, domain);
        const email = `pg-first-${unique()}@${domain}`;
        const signedIn = await signInWithSso(
          await createIdentityProvider(),
          provider.providerId,
          verifiedClaims(`pg-first-${unique()}`, email),
        );
        expect(signedIn.location.searchParams.get("error")).toBeNull();
        const current = await sessionOf(signedIn.cookieHeader());
        const userId =
          current?.user.id ?? panic("the first SSO sign-in kept no session");
        expect(current?.user.email).toBe(email);
        expect(
          await rootDb
            .select({ ssoProviderId: session.ssoProviderId })
            .from(session)
            .where(eq(session.userId, userId)),
        ).toEqual([{ ssoProviderId: provider.id }]);
        expect(
          await rootDb
            .select({
              providerId: account.providerId,
              generation: account.ssoProviderId,
            })
            .from(account)
            .where(eq(account.userId, userId)),
        ).toEqual([
          { providerId: provider.providerId, generation: provider.id },
        ]);
      } finally {
        await deleteOrganizationsForTest(rootDb, [organization.id]);
      }
    });
  });
}
