import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import {
  account,
  member,
  oauthClient,
  oauthConsent,
  organization as firms,
  session,
  ssoProvider,
} from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { sessionScope } from "@/api/lib/auth/session-scope";
import {
  sessionScopeAllowsOrganization,
  sessionScopeColumns,
  ssoAdmitsSession,
} from "@/api/lib/db/sso-access";
import { signInHuman } from "@/api/tests/helpers/human-session";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  createIdentityProvider,
  createOrganization,
  fixtureOidcConfig,
  holdVerifiedDomain,
  IDP_ORIGIN,
  sessionOf,
  signInWithSso,
  unique,
  verifiedClaims,
} from "@/api/tests/helpers/sso-identity-provider";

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
        const choices = async (browser: { cookieHeader: () => string }) => {
          const current =
            (await sessionOf(browser.cookieHeader())) ??
            panic("Expected live session");
          return await rootDb
            .select({ id: firms.id })
            .from(session)
            .innerJoin(member, eq(member.userId, session.userId))
            .innerJoin(firms, eq(firms.id, member.organizationId))
            .where(
              and(
                eq(session.id, current.session.id),
                inArray(firms.id, ids),
                ssoAdmitsSession(firms.id),
                sessionScopeAllowsOrganization(firms.id),
              ),
            )
            .orderBy(firms.id);
        };
        expect(await choices(independent)).toEqual(
          ids.toSorted().map((id) => ({ id })),
        );
        expect(await choices(returning)).toEqual([{ id: first.id }]);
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
              target: firms.id,
              ...sessionScopeColumns,
              admitted: sessionScopeAllowsOrganization(firms.id),
            })
            .from(session)
            .crossJoin(firms)
            .where(
              and(
                inArray(
                  session.id,
                  origins.map(({ id }) => id),
                ),
                inArray(firms.id, ids),
              ),
            );
          const choices = new Map<string, string[]>();
          for (const row of rows) {
            const scope = sessionScope(row);
            expect(row.admitted, row.id).toBe(
              scope.kind === "independent" ||
                ((scope.kind === "company" || scope.kind === "handoff") &&
                  scope.organizationId === row.target),
            );
            if (row.id === direct) {
              expect(scope.kind).toBe("independent");
            }
            if (row.id === handoff && row.scopeOrganizationId !== null) {
              expect(scope.kind).toBe("handoff");
            }
            if (row.id === company && row.scopeOrganizationId !== null) {
              expect(scope.kind).toBe("company");
            }
            const targets = choices.get(row.id) ?? [];
            if (row.admitted) {
              targets.push(row.target);
            }
            choices.set(row.id, targets);
          }
          return choices;
        };
        const before = await read();
        expect(before.get(direct)?.toSorted()).toEqual(ids.toSorted());
        expect(before.get(company)).toEqual([]);
        expect(before.get(handoff)).toEqual([second.id]);
        expect(before.get(both)).toEqual([]);
        await rootDb.insert(account).values({
          id: Bun.randomUUIDv7(),
          providerId: provider.providerId,
          ssoProviderId: provider.id,
          userId,
          accountId: unique(),
          updatedAt: new Date(0),
        });
        const linked = await read();
        expect(linked.get(company)).toEqual([first.id]);
        expect(linked.get(both)).toEqual([]);
        await rootDb.delete(ssoProvider).where(eq(ssoProvider.id, provider.id));
        expect((await read()).get(company)).toEqual([]);
        await rootDb
          .insert(ssoProvider)
          .values({ ...provider, id: Bun.randomUUIDv7() });
        expect((await read()).get(company)).toEqual([]);
        await rootDb
          .update(oauthConsent)
          .set({ referenceId: null })
          .where(eq(oauthConsent.id, consentId));
        expect((await read()).get(handoff)).toEqual([]);
        await rootDb
          .delete(oauthClient)
          .where(eq(oauthClient.clientId, clientId));
        const after = await read();
        expect(after.has(handoff)).toBe(false);
        expect(after.has(both)).toBe(false);
        expect(after.get(direct)?.toSorted()).toEqual(ids.toSorted());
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
