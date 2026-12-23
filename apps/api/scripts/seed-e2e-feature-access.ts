import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import {
  e2eFeatureAccessFixtureSchema,
  routeSmokeScaleEmail,
  type RouteSmokeScaleSize,
} from "@stll/scripts/src/e2e-feature-access-fixture";

import type { FeatureAccessGrants } from "@/api/lib/feature-access/grants-schema";
import {
  type FeatureId,
  LEGAL_LISTS_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import { requireLocalDevOpen } from "@/api/runtime-mode";

// Refuse before importing the database-owning seed module.
requireLocalDevOpen("Feature access seeding");

const INVOICE_LINKS_FEATURE_ID = "invoice-links" satisfies FeatureId;

const { ensureMembershipExists, ensureOrganizationExists, ensureUserExists } =
  await import("./seed-test-user");
const organizationId = Bun.randomUUIDv7();
const email = `lists-${organizationId}@stella.dev`;
// Keep the shared test users in their original organization: OAuth journeys
// rely on their single membership to resume consent without an org picker.
const userId = await ensureUserExists({
  id: Bun.randomUUIDv7(),
  name: "Lists browser test",
  email,
});
await ensureOrganizationExists(organizationId);
await ensureMembershipExists({ organizationId, userId, role: "owner" });

type SeedOwnerOptions = {
  name: string;
  emailFor: (organizationId: string) => string;
};

/** A new organization with one owner. */
const seedOwner = async ({ name, emailFor }: SeedOwnerOptions) => {
  const ownOrganizationId = Bun.randomUUIDv7();
  const ownerEmail = emailFor(ownOrganizationId);
  const ownerId = await ensureUserExists({
    id: Bun.randomUUIDv7(),
    name,
    email: ownerEmail,
  });
  await ensureOrganizationExists(ownOrganizationId);
  await ensureMembershipExists({
    organizationId: ownOrganizationId,
    userId: ownerId,
    role: "owner",
  });
  return { organizationId: ownOrganizationId, email: ownerEmail };
};
const seedScaleOwner = async (size: RouteSmokeScaleSize) =>
  await seedOwner({
    name: `Route smoke ${size}`,
    emailFor: (id) => routeSmokeScaleEmail(size, id),
  });
const routeSmokeScale = {
  small: await seedScaleOwner("small"),
  large: await seedScaleOwner("large"),
};
const invoiceLinks = await seedOwner({
  name: "Invoice link browser test",
  emailFor: (id) => `invoice-links-${id}@stella.dev`,
});

const grants = {
  [LEGAL_LISTS_FEATURE_ID]: [
    { type: "organization", organizationId },
    ...Object.values(routeSmokeScale).map(({ organizationId: id }) => ({
      type: "organization" as const,
      organizationId: id,
    })),
  ],
  [INVOICE_LINKS_FEATURE_ID]: [
    { type: "organization", organizationId: invoiceLinks.organizationId },
  ],
} as const satisfies FeatureAccessGrants;
const directory = path.resolve(import.meta.dirname, "../../../.playwright");
await mkdir(directory, { recursive: true });
await writeFile(
  path.join(directory, "feature-access.json"),
  JSON.stringify(
    v.parse(e2eFeatureAccessFixtureSchema, {
      organizationId,
      email,
      grants,
      routeSmokeScale,
      invoiceLinks,
    }),
  ),
  { mode: 0o600 },
);
process.exit(0);
