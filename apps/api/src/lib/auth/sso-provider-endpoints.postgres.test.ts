import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  SSO_PROVIDER_OIDC_CONFIG_SCOPE,
  ssoProvider,
} from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { env } from "@/api/env";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { sealText } from "@/api/lib/db/sealed-text";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import { signInHuman } from "@/api/tests/helpers/human-session";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  createOrganization,
  fixtureOidcConfig,
  IDP_ORIGIN,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";

// timeout: each test signs an owner in by email code against Postgres.
setDefaultTimeout(120_000);

const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const WITHOUT_ENDPOINTS = {
  authorizationEndpoint: undefined,
  tokenEndpoint: undefined,
  jwksEndpoint: undefined,
} as const;

const organizationFixture = async (name: string) => {
  const owner = await signInHuman(`endpoints-${name}-${unique()}@stella.dev`);
  const organization = await createOrganization(owner, `endpoints-${name}`);
  return {
    organizationId: brandPersistedOrganizationId(organization.id),
    domain: `endpoints-${name}-${unique()}.example.test`,
  };
};

/** A provider stored with a complete configuration. */
const storeProvider = async (organizationId: string, domain: string) => {
  const provider = { id: Bun.randomUUIDv7(), providerId: `sso_${unique()}` };
  await rootDb.insert(ssoProvider).values({
    ...provider,
    organizationId,
    issuer: IDP_ORIGIN,
    domain,
    oidcConfig: fixtureOidcConfig(),
  });
  return provider;
};

const writeRefused = async (write: () => Promise<unknown>) => await write();

/** Every message along an error's cause chain. */
const messagesOf = (error: unknown): string => {
  const messages: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    messages.push(current.message);
    current = current.cause;
  }
  return messages.join(" <- ");
};

const storedProviders = async (organizationId: string) =>
  await rootDb
    .select({ id: ssoProvider.id })
    .from(ssoProvider)
    .where(eq(ssoProvider.organizationId, organizationId));

if (!runPostgres || !process.env["DATABASE_URL"]) {
  describe.skip("OIDC provider endpoints (postgres)", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {});
  });
} else {
  describe("OIDC provider endpoints (postgres)", () => {
    test("a configuration without its endpoints is never written", async () => {
      const fixture = await organizationFixture("write");
      try {
        // The column refuses the value while the statement is built, which
        // throws inside `then`; an async call turns that into a rejection.
        const inserted = await rejectionOf(
          writeRefused(
            async () =>
              await rootDb.insert(ssoProvider).values({
                id: Bun.randomUUIDv7(),
                providerId: `sso_${unique()}`,
                organizationId: fixture.organizationId,
                issuer: IDP_ORIGIN,
                domain: fixture.domain,
                oidcConfig: fixtureOidcConfig(WITHOUT_ENDPOINTS),
              }),
          ),
        );
        expect(messagesOf(inserted)).toContain("endpoints");
        expect(await storedProviders(fixture.organizationId)).toEqual([]);

        // Nor can a stored provider be rewritten to lose them, one at a time.
        const provider = await storeProvider(
          fixture.organizationId,
          fixture.domain,
        );
        for (const missing of Object.keys(WITHOUT_ENDPOINTS)) {
          const updated = await rejectionOf(
            writeRefused(
              async () =>
                await rootDb
                  .update(ssoProvider)
                  .set({ oidcConfig: fixtureOidcConfig({ [missing]: "" }) })
                  .where(eq(ssoProvider.id, provider.id)),
            ),
          );
          expect(messagesOf(updated), missing).toContain("endpoints");
        }
        const [kept] = await rootDb
          .select({ oidcConfig: ssoProvider.oidcConfig })
          .from(ssoProvider)
          .where(eq(ssoProvider.id, provider.id));
        expect(kept?.oidcConfig).toBe(fixtureOidcConfig());
      } finally {
        await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
      }
    });

    test("a row stored before endpoints were required stays readable and sign-in asks for a reconnect", async () => {
      const fixture = await organizationFixture("legacy");
      try {
        const provider = await storeProvider(
          fixture.organizationId,
          fixture.domain,
        );
        const legacy = fixtureOidcConfig(WITHOUT_ENDPOINTS);
        const sealed = sealText(
          SSO_PROVIDER_OIDC_CONFIG_SCOPE,
          legacy,
        ).unwrap();
        await rootDb.execute(
          sql`update sso_provider set oidc_config = ${sealed} where id = ${provider.id}`,
        );

        const [read] = await rootDb
          .select({ oidcConfig: ssoProvider.oidcConfig })
          .from(ssoProvider)
          .where(eq(ssoProvider.id, provider.id));
        expect(read?.oidcConfig).toBe(legacy);

        const started = await sendAuthRequest(
          getAuth(),
          new Request(getAuthEndpointUrl("sign-in/sso"), {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: new URL(env.FRONTEND_URL).origin,
            },
            body: JSON.stringify({
              providerId: provider.providerId,
              callbackURL: "/",
            }),
          }),
        );
        expect(started.status).toBe(400);
        expect(await started.json()).toMatchObject({
          code: "sso_provider_reconnect_required",
        });
      } finally {
        await deleteOrganizationsForTest(rootDb, [fixture.organizationId]);
      }
    });
  });
}
