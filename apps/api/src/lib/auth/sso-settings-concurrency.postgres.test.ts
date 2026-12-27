import { panic, Result } from "better-result";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { SSO_SIGN_IN_METHOD_REQUIRED_CODE } from "@stll/api-contract/sso-entry";
import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  account,
  organization,
  organizationSsoDomain,
  scimManagedConnection,
  scimManagedCredential,
  ssoProvider,
  user,
} from "@/api/db/auth-schema";
import {
  createOrgOidcProvider,
  createOrgSsoDomain,
  deleteOrgSsoProvider,
  recordOrgSsoDomainCheck,
  rootDb,
  updateOrgSsoRequirement,
} from "@/api/db/root";
import { ssoProviderUrls } from "@/api/handlers/organization-settings/sso/sso-urls";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { createOrganizationScimToken } from "@/api/lib/auth/scim-management";
import { probeOidcDiscovery } from "@/api/lib/auth/sso-discovery";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { unlinkAccountWithConfirmation } from "@/api/lib/auth/unlink-account-runtime";
import type { SafeId } from "@/api/lib/branded-types";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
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
/** Owners whose account audit history may keep their row. */
const auditedOwners: SafeId<"user">[] = [];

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
    email: owner.email,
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

type HeldOrganization = {
  /** A session of its own, for looking on. */
  db: GatedTestDb;
  holderPid: number;
  /** Lets go of the organization and waits until it is free. */
  release: () => Promise<void>;
};

/** Runs `run` while another session holds the organization's row. */
const whileOrganizationIsHeld = async <T>(
  url: string,
  { organizationId }: Firm,
  run: (held: HeldOrganization) => Promise<T>,
): Promise<T> =>
  await withGatedTestClients(url, async ({ openClient }) => {
    const { db } = openClient();
    const { db: holderDb } = openClient({ max: 1 });
    const held = Promise.withResolvers<number>();
    const released = Promise.withResolvers<undefined>();
    const holder = holderDb.transaction(async (tx) => {
      const [row] = await tx
        .select({ pid: sql<number>`pg_backend_pid()` })
        .from(organization)
        .where(eq(organization.id, organizationId))
        .for("update");
      held.resolve(row?.pid ?? panic("The organization has no row"));
      await released.promise;
    });
    const release = async () => {
      released.resolve(undefined);
      await holder;
    };
    try {
      // A holder that fails never reports its backend.
      const holderPid = await Promise.race([
        held.promise,
        holder.then(() => panic("The holder ended early")),
      ]);
      return await run({ db, holderPid, release });
    } finally {
      await release();
    }
  });

/**
 * Runs `change` twice on sessions of their own. Both have started, and wait,
 * before either may go on.
 */
const twiceAtOnce = async <T>(
  url: string,
  firm: Firm,
  change: (index: number) => Promise<T>,
): Promise<T[]> =>
  await whileOrganizationIsHeld(
    url,
    firm,
    async ({ db, holderPid, release }) => {
      const first = change(0);
      const firstPid = await backendWaitingFor(db, [holderPid]);
      const second = change(1);
      await backendWaitingFor(db, [holderPid, firstPid]);
      await release();
      return await Promise.all([first, second]);
    },
  );

/** What each of two changes came to, whichever went first. */
const outcomes = (
  results: readonly Result<unknown, { reason: string }>[],
): string[] =>
  results
    .map((result) => (result.isOk() ? "saved" : result.error.reason))
    .toSorted();

/** Connects one more provider and binds the owner to it. */
const connectOwner = async (firm: Firm) => {
  const providerRecordId = Bun.randomUUIDv7();
  const accountId = Bun.randomUUIDv7();
  const providerId = `sso_${unique()}`;
  await rootDb.insert(ssoProvider).values({
    id: providerRecordId,
    providerId,
    organizationId: firm.organizationId,
    issuer: IDP_ORIGIN,
    domain: firm.domain,
    oidcConfig: fixtureOidcConfig(),
  });
  await rootDb.insert(account).values({
    id: accountId,
    accountId: unique(),
    providerId,
    ssoProviderId: providerRecordId,
    userId: firm.userId,
    createdAt: DOMAIN_VERIFIED_AT,
    updatedAt: DOMAIN_VERIFIED_AT,
  });
  return { providerRecordId, accountId };
};

const requireSso = async (firm: Firm) => {
  const [outcome] = outcomes([
    await updateOrgSsoRequirement({
      organizationId: firm.organizationId,
      requirement: "required",
      recordAuditEvent: firm.recordAuditEvent,
    }),
  ]);
  return outcome;
};

const removeProvider = async (firm: Firm, providerId: string) => {
  const [outcome] = outcomes([
    await deleteOrgSsoProvider({
      organizationId: firm.organizationId,
      providerId,
      recordAuditEvent: firm.recordAuditEvent,
    }),
  ]);
  return outcome;
};

/** The owner confirms by emailed code and disconnects one sign-in. */
const disconnect = async ({ userId, email }: Firm, accountId: string) => {
  owners.splice(owners.indexOf(userId), 1);
  auditedOwners.push(userId);
  const otp = (
    await createConfirmationOtp({ purpose: "unlink-account", email })
  ).unwrap();
  const result = await unlinkAccountWithConfirmation({
    session: { user: { id: userId, email } },
    body: { accountId, otp },
  });
  return result.isOk() ? "saved" : result.error.body?.code;
};

/** The owner's sign-ins that a provider of the firm still backs. */
const ownersWaysIn = async ({ organizationId, userId }: Firm) =>
  (
    await rootDb
      .select({ id: account.id })
      .from(account)
      .innerJoin(ssoProvider, eq(account.ssoProviderId, ssoProvider.id))
      .where(
        and(
          eq(account.userId, userId),
          eq(ssoProvider.organizationId, organizationId),
        ),
      )
  ).length;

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
      for (const id of auditedOwners.splice(0)) {
        await rootDb.delete(account).where(eq(account.userId, id));
        await rootDb
          .update(user)
          .set({
            name: "Removed account",
            email: `${id}@removed.sign-in.test`,
            deletedAt: DOMAIN_VERIFIED_AT,
          })
          .where(eq(user.id, id));
      }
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

      expect(outcomes(created)).toEqual([
        "saved",
        "sso_provider_limit_reached",
      ]);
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

      expect(outcomes(created)).toEqual(["saved", "sso_domain_limit_reached"]);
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

      const answered = created.map((result) => result.unwrap().token.id);
      const stored = await rootDb
        .select({
          connection: scimManagedConnection.id,
          token: scimManagedCredential.credentialId,
          status: scimManagedCredential.status,
        })
        .from(scimManagedCredential)
        .innerJoin(
          scimManagedConnection,
          eq(
            scimManagedCredential.connectionRecordId,
            scimManagedConnection.id,
          ),
        )
        .where(
          eq(scimManagedConnection.provisioningDomainId, firm.organizationId),
        );
      expect(stored.map(({ token }) => token).toSorted()).toEqual(
        answered.toSorted(),
      );
      expect(new Set(answered).size).toBe(2);
      expect(stored.map(({ status }) => status)).toEqual(["active", "active"]);
      expect(new Set(stored.map(({ connection }) => connection)).size).toBe(1);
    });

    test.each([
      { first: "removal", second: SSO_SIGN_IN_METHOD_REQUIRED_CODE },
      { first: "disconnect", second: "sso_provider_in_use_while_required" },
    ] as const)(
      "removing one provider while the owner disconnects from the other leaves them a way in: $first first",
      async ({ first, second }) => {
        const firm = await createFirm();
        const removedOne = await connectOwner(firm);
        const otherOne = await connectOwner(firm);
        expect(await requireSso(firm)).toBe("saved");

        const answers = await twiceAtOnce(databaseUrl, firm, async (index) =>
          (index === 0) === (first === "removal")
            ? await removeProvider(firm, removedOne.providerRecordId)
            : await disconnect(firm, otherOne.accountId),
        );

        expect(answers).toEqual(["saved", second]);
        expect(await ownersWaysIn(firm)).toBe(1);
      },
    );

    test.each([
      {
        first: "requirement",
        second: SSO_SIGN_IN_METHOD_REQUIRED_CODE,
        waysIn: 1,
      },
      { first: "disconnect", second: "sso_members_not_signed_in", waysIn: 0 },
    ] as const)(
      "requiring SSO while the owner disconnects their only company sign-in: $first first",
      async ({ first, second, waysIn }) => {
        const firm = await createFirm();
        const { accountId } = await connectOwner(firm);
        // One more sign-in method, so the disconnected one is not their last.
        await rootDb.insert(account).values({
          id: Bun.randomUUIDv7(),
          accountId: unique(),
          providerId: "google",
          userId: firm.userId,
          createdAt: DOMAIN_VERIFIED_AT,
          updatedAt: DOMAIN_VERIFIED_AT,
        });

        const answers = await twiceAtOnce(databaseUrl, firm, async (index) =>
          (index === 0) === (first === "requirement")
            ? await requireSso(firm)
            : await disconnect(firm, accountId),
        );

        expect(answers).toEqual(["saved", second]);
        expect(await ownersWaysIn(firm)).toBe(waysIn);
      },
    );

    test("saving a domain's check waits for the organization before it takes the domain", async () => {
      const firm = await createFirm();
      const checkedAt = new Date(DOMAIN_VERIFIED_AT.getTime() + 60_000);

      const checked = await whileOrganizationIsHeld(
        databaseUrl,
        firm,
        async ({ db, holderPid, release }) => {
          const check = recordOrgSsoDomainCheck({
            organizationId: firm.organizationId,
            domainId: firm.domainId,
            verified: true,
            checkedAt,
            recordAuditEvent: firm.recordAuditEvent,
          });
          await backendWaitingFor(db, [holderPid]);
          // Whoever holds the organization, as a removal does, can still take
          // the domain.
          const free = await db.transaction(
            async (tx) =>
              await tx
                .select({ id: organizationSsoDomain.id })
                .from(organizationSsoDomain)
                .where(eq(organizationSsoDomain.id, firm.domainId))
                .for("update", { skipLocked: true }),
          );
          await release();
          const result = await check;
          expect(free).toEqual([{ id: firm.domainId }]);
          return result;
        },
      );

      expect(checked.unwrap().id).toBe(firm.domainId);
      const [stored] = await rootDb
        .select({ verifiedAt: organizationSsoDomain.verifiedAt })
        .from(organizationSsoDomain)
        .where(eq(organizationSsoDomain.id, firm.domainId));
      expect(stored?.verifiedAt).toEqual(checkedAt);
    });
  });
}
