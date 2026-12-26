import { panic, Result } from "better-result";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  organization,
  organizationSsoDomain,
  scimManagedConnection,
  ssoProvider,
  user,
} from "@/api/db/auth-schema";
import {
  createOrgOidcProvider,
  createOrgSsoDomain,
  deleteOrgSsoDomain,
  recordOrgSsoDomainCheck,
  rootDb,
} from "@/api/db/root";
import { ssoProviderUrls } from "@/api/handlers/organization-settings/sso/sso-urls";
import { runInProcessScope } from "@/api/lib/async-context/context-stores";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createOrganizationScimToken } from "@/api/lib/auth/scim-management";
import { probeOidcDiscovery } from "@/api/lib/auth/sso-discovery";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { signInHuman } from "@/api/tests/helpers/human-session";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  CLIENT_ID,
  createIdentityProvider,
  createOrganization,
  fixtureOidcConfig,
  IDP_ORIGIN,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// timeout: each case signs an owner in by email code against Postgres.
setDefaultTimeout(60_000);

const PROVIDER_LIMIT = 50;
const DOMAIN_LIMIT = 100;

/** When the fixture domain passed its check; any past instant. */
const DOMAIN_VERIFIED_AT = new Date("2026-01-01T00:00:00.000Z");

const organizations: string[] = [];
const owners: SafeId<"user">[] = [];

const createFirm = async () => {
  const owner = await signInHuman(`settings-owner-${unique()}@stella.dev`);
  owners.push(owner.userId);
  const { id } = await createOrganization(owner, "settings");
  organizations.push(id);
  const organizationId = brandPersistedOrganizationId(id);
  const domain = `settings-${unique()}.example.test`;
  const domainId = Bun.randomUUIDv7();
  await rootDb.insert(organizationSsoDomain).values({
    id: domainId,
    organizationId,
    domain,
    verificationToken: `fixture-${unique()}`,
    verifiedAt: DOMAIN_VERIFIED_AT,
    createdBy: owner.userId,
  });
  return {
    organizationId,
    userId: owner.userId,
    domain,
    domainId,
    // Writes the entry, which refers to the organization's row.
    recordAuditEvent: createBackgroundAuditRecorder({
      organizationId,
      userId: owner.userId,
      workspaceId: null,
      execution: {
        performer: { type: "user", id: owner.userId },
        trigger: { type: "system", source: "sso_settings_concurrency_test" },
      },
    }),
  };
};

type Firm = Awaited<ReturnType<typeof createFirm>>;

/** A backend that waits for one of `holders` and is none of them. */
const backendWaitingFor = async (
  db: GatedTestDb,
  holders: readonly number[],
): Promise<number> =>
  await waitForExternalState({
    description: "a backend waits for a holder",
    intervalMs: 10,
    timeoutMs: 20_000,
    read: async () => {
      const pids = sql`ARRAY[${sql.join(
        holders.map((pid) => sql`${pid}::integer`),
        sql`, `,
      )}]`;
      const [row] = await db.execute<{ pid: number }>(
        sql`SELECT pid FROM pg_stat_activity WHERE pg_blocking_pids(pid) && ${pids} AND NOT pid = ANY(${pids}) LIMIT 1`,
      );
      return row?.pid;
    },
  });

/**
 * Runs `change` twice on sessions of their own. Both have started, and wait,
 * before either may go on.
 */
const twiceAtOnce = async <T>(
  url: string,
  { organizationId }: Firm,
  change: (index: number) => Promise<T>,
): Promise<T[]> =>
  await withGatedTestClients(url, async ({ openClient }) => {
    const { db } = openClient();
    const { db: holderDb } = openClient({ max: 1 });
    const held = Promise.withResolvers<number>();
    const release = Promise.withResolvers<undefined>();
    const holder = holderDb.transaction(async (tx) => {
      const [row] = await tx
        .select({ pid: sql<number>`pg_backend_pid()` })
        .from(organization)
        .where(eq(organization.id, organizationId))
        .for("update");
      held.resolve(row?.pid ?? panic("The organization has no row"));
      await release.promise;
    });
    const changes: Promise<T>[] = [];
    try {
      const holderPid = await held.promise;
      changes.push(change(0));
      const firstPid = await backendWaitingFor(db, [holderPid]);
      changes.push(change(1));
      await backendWaitingFor(db, [holderPid, firstPid]);
      release.resolve(undefined);
      return await Promise.all(changes);
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([holder, ...changes]);
    }
  });

/** What each of two changes came to, whichever went first. */
const outcomes = (
  results: readonly Result<unknown, { reason: string }>[],
): string[] =>
  results
    .map((result) => (result.isOk() ? "saved" : result.error.reason))
    .toSorted();

const discover = async () => {
  const idp = await createIdentityProvider();
  return (
    await probeOidcDiscovery({
      issuer: IDP_ORIGIN,
      permit: grantThirdPartyOutboundPermit(),
      fetchBytes: async ({ url }) => {
        const response = await idp.handle(new URL(url), new URLSearchParams());
        return Result.ok({
          status: response.status,
          ok: response.ok,
          headers: response.headers,
          body: await response.arrayBuffer(),
        });
      },
    })
  ).unwrap();
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("sign-in settings changed at the same time (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests).toBe(true);
    });
  });
} else {
  describe("sign-in settings changed at the same time (postgres)", () => {
    afterEach(async () => {
      await deleteOrganizationsForTest(rootDb, organizations.splice(0));
      await rootDb.delete(user).where(inArray(user.id, owners.splice(0)));
    });

    test("two identity providers asked for at once stop at the limit", async () => {
      const firm = await createFirm();
      await rootDb.insert(ssoProvider).values(
        Array.from({ length: PROVIDER_LIMIT - 1 }, (_, index) => ({
          id: Bun.randomUUIDv7(),
          providerId: `sso_${unique()}_${index}`,
          organizationId: firm.organizationId,
          issuer: IDP_ORIGIN,
          domain: firm.domain,
          oidcConfig: fixtureOidcConfig(),
        })),
      );
      const discovery = await discover();

      const created = await twiceAtOnce(
        databaseUrl,
        firm,
        async (index) =>
          await createOrgOidcProvider({
            organizationId: firm.organizationId,
            userId: firm.userId,
            displayName: `Provider ${index}`,
            discovery,
            clientId: CLIENT_ID,
            clientSecret: "fixture-client-secret",
            domains: [firm.domain],
            urls: ssoProviderUrls,
            recordAuditEvent: firm.recordAuditEvent,
          }),
      );

      expect(outcomes(created)).toEqual(["invalid_config", "saved"]);
      expect(
        await rootDb.$count(
          ssoProvider,
          eq(ssoProvider.organizationId, firm.organizationId),
        ),
      ).toBe(PROVIDER_LIMIT);
    });

    test("two domains added at once stop at the limit", async () => {
      const firm = await createFirm();
      await rootDb.insert(organizationSsoDomain).values(
        // One place short of the limit, the firm's own domain included.
        Array.from({ length: DOMAIN_LIMIT - 2 }, (_, index) => ({
          id: Bun.randomUUIDv7(),
          organizationId: firm.organizationId,
          domain: `d${index}-${unique()}.example.test`,
          verificationToken: `fixture-${unique()}`,
          createdBy: firm.userId,
        })),
      );

      const created = await twiceAtOnce(
        databaseUrl,
        firm,
        async (index) =>
          await createOrgSsoDomain({
            organizationId: firm.organizationId,
            domain: `new${index}-${unique()}.example.test`,
            createdBy: firm.userId,
            recordAuditEvent: firm.recordAuditEvent,
          }),
      );

      expect(outcomes(created)).toEqual(["invalid_config", "saved"]);
      expect(
        await rootDb.$count(
          organizationSsoDomain,
          eq(organizationSsoDomain.organizationId, firm.organizationId),
        ),
      ).toBe(DOMAIN_LIMIT);
    });

    test("two first directory tokens asked for at once share one connection", async () => {
      const firm = await createFirm();

      const created = await twiceAtOnce(
        databaseUrl,
        firm,
        async () =>
          await createOrganizationScimToken({
            organizationId: firm.organizationId,
            actorId: firm.userId,
            recordAuditEvent: firm.recordAuditEvent,
          }),
      );

      expect(outcomes(created)).toEqual(["saved", "saved"]);
      expect(
        await rootDb.$count(
          scimManagedConnection,
          eq(scimManagedConnection.provisioningDomainId, firm.organizationId),
        ),
      ).toBe(1);
    });

    test("a domain removed while its check is saved ends removed, and both answer", async () => {
      const firm = await createFirm();
      const target = {
        organizationId: firm.organizationId,
        domainId: firm.domainId,
      };

      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const removals: ReturnType<typeof deleteOrgSsoDomain>[] = [];
        // The removal arrives once the check has changed the domain, before
        // its audit entry.
        const recordOnceRemovalWaits: AuditRecorder = async (tx, event) => {
          const [row] = await tx
            .select({ pid: sql<number>`pg_backend_pid()` })
            .from(organizationSsoDomain)
            .where(eq(organizationSsoDomain.id, firm.domainId));
          const pid = row?.pid ?? panic("The check has no backend");
          // Another request: it carries none of the check's transaction.
          removals.push(
            runInProcessScope(
              async () =>
                await deleteOrgSsoDomain({
                  ...target,
                  recordAuditEvent: firm.recordAuditEvent,
                }),
            ),
          );
          await backendWaitingFor(db, [pid]);
          await firm.recordAuditEvent(tx, event);
        };

        const checked = await recordOrgSsoDomainCheck({
          ...target,
          verified: true,
          checkedAt: new Date(DOMAIN_VERIFIED_AT.getTime() + 60_000),
          recordAuditEvent: recordOnceRemovalWaits,
        });
        const removed = await Promise.all(removals);

        expect(checked.unwrap().id).toBe(firm.domainId);
        expect(removed.map((result) => result.unwrap().id)).toEqual([
          firm.domainId,
        ]);
      });
      expect(
        await rootDb.$count(
          organizationSsoDomain,
          eq(organizationSsoDomain.id, firm.domainId),
        ),
      ).toBe(0);
    });
  });
}
