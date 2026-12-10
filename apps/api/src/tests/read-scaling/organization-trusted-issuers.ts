import {
  AUTO_CONNECT_ISSUER_ORIGINS,
  MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION,
} from "@stll/api-contract/auto-connect";

import { organizationTrustedIssuer } from "@/api/db/auth-schema";
import type { seedEntityReadScaling } from "@/api/tests/read-scaling/entity-fixture";

type ReadFixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;

const seeded = new WeakMap<ReadFixture, Promise<void>>();

/**
 * The fixture's organization trusting as many auto-connect issuers as an
 * organization may, on the fixture's own connection. Seeded once per fixture.
 */
export const seedOrganizationTrustedIssuers = async (
  fixture: ReadFixture,
): Promise<void> => {
  const existing = seeded.get(fixture);
  if (existing !== undefined) {
    await existing;
    return;
  }
  const seeding = (async () => {
    await fixture.db.insert(organizationTrustedIssuer).values(
      Array.from({ length: MAX_AUTO_CONNECT_ISSUERS_PER_ORGANIZATION }, () => ({
        id: Bun.randomUUIDv7(),
        organizationId: fixture.organizationId,
        issuer: `${AUTO_CONNECT_ISSUER_ORIGINS[0]}/issuers/${Bun.randomUUIDv7()}`,
        createdBy: fixture.userId,
      })),
    );
  })();
  seeded.set(fixture, seeding);
  await seeding;
};
