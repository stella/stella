import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { parseTimeZoneId } from "@stll/time";
import type { TimeZoneId } from "@stll/time";

import { organization } from "@/api/db/auth-schema";
import { organizationSettings, workspaces } from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  readOrganizationTimeZone,
  readWorkspaceOrganizationTimeZone,
} from "@/api/lib/organization-time-zone";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";

const db = await getTestDb();
const inTransaction = transactionScopedDb(db);
const readZone = async (organizationId: SafeId<"organization">) =>
  await inTransaction(
    async (tx) => await readOrganizationTimeZone(tx, organizationId),
  );
const readWorkspaceZone = async (workspaceId: SafeId<"workspace">) =>
  await inTransaction(
    async (tx) => await readWorkspaceOrganizationTimeZone(tx, workspaceId),
  );
const zone = (id: string): TimeZoneId =>
  parseTimeZoneId(id) ?? panic(`Runtime does not know ${id}`);

/** Each test owns its organizations, including the row it changes. */
const ORGANIZATIONS = {
  invalidZone: mintAuthProviderId<"organization">(),
  workspaceChosen: mintAuthProviderId<"organization">(),
  workspaceNeverSaved: mintAuthProviderId<"organization">(),
  chosen: mintAuthProviderId<"organization">(),
  czechDefault: mintAuthProviderId<"organization">(),
  germanDefault: mintAuthProviderId<"organization">(),
  neverSaved: mintAuthProviderId<"organization">(),
};
const chosenWorkspaceId = createSafeId<"workspace">();
const neverSavedWorkspaceId = createSafeId<"workspace">();

beforeAll(async () => {
  await db.insert(organization).values(
    Object.values(ORGANIZATIONS).map((id) => ({
      id,
      name: "Time zone fixture",
      slug: id,
      createdAt: new Date(),
    })),
  );
  await db.insert(organizationSettings).values([
    {
      id: createSafeId<"organizationSettings">(),
      organizationId: ORGANIZATIONS.invalidZone,
      practiceJurisdictions: [
        { countryCode: "DE", isPrimary: true },
        { countryCode: "SK", isPrimary: false },
      ],
    },
    {
      id: createSafeId<"organizationSettings">(),
      organizationId: ORGANIZATIONS.workspaceChosen,
      timeZone: zone("America/New_York"),
      practiceJurisdictions: [{ countryCode: "CZ", isPrimary: true }],
    },
    {
      id: createSafeId<"organizationSettings">(),
      organizationId: ORGANIZATIONS.chosen,
      timeZone: parseTimeZoneId("America/New_York"),
      practiceJurisdictions: [{ countryCode: "CZ", isPrimary: true }],
    },
    {
      id: createSafeId<"organizationSettings">(),
      organizationId: ORGANIZATIONS.czechDefault,
      practiceJurisdictions: [
        { countryCode: "DE", isPrimary: false },
        { countryCode: "CZ", isPrimary: true },
      ],
    },
    {
      id: createSafeId<"organizationSettings">(),
      organizationId: ORGANIZATIONS.germanDefault,
      practiceJurisdictions: [
        { countryCode: "DE", isPrimary: true },
        { countryCode: "SK", isPrimary: false },
      ],
    },
  ]);
  await db.insert(workspaces).values([
    {
      id: chosenWorkspaceId,
      organizationId: ORGANIZATIONS.workspaceChosen,
      name: "Chosen zone matter",
      reference: chosenWorkspaceId,
    },
    {
      id: neverSavedWorkspaceId,
      organizationId: ORGANIZATIONS.workspaceNeverSaved,
      name: "Default zone matter",
      reference: neverSavedWorkspaceId,
    },
  ]);
});

afterAll(async () => {
  try {
    await deleteOrganizationsForTest(db, Object.values(ORGANIZATIONS));
  } finally {
    await releaseTestDb();
  }
});

describe("reading an organization's time zone", () => {
  test("a chosen zone wins, else the primary jurisdiction decides", async () => {
    expect({
      chosen: await readZone(ORGANIZATIONS.chosen),
      czechDefault: await readZone(ORGANIZATIONS.czechDefault),
      germanDefault: await readZone(ORGANIZATIONS.germanDefault),
      neverSaved: await readZone(ORGANIZATIONS.neverSaved),
    }).toEqual({
      chosen: zone("America/New_York"),
      czechDefault: zone("Europe/Prague"),
      germanDefault: zone("Europe/Berlin"),
      neverSaved: zone("UTC"),
    });
  });

  test("a workspace reads its organization's zone", async () => {
    expect(await readWorkspaceZone(chosenWorkspaceId)).toBe(
      zone("America/New_York"),
    );
    expect(await readWorkspaceZone(neverSavedWorkspaceId)).toBe(zone("UTC"));
  });

  test("a stored zone the runtime does not know is an invariant break", async () => {
    // Only a write that bypassed parseTimeZoneId can store this.
    await db.execute(
      sql`UPDATE organization_settings SET time_zone = 'Mars/Olympus_Mons' WHERE organization_id = ${ORGANIZATIONS.invalidZone}`,
    );
    // bun-types declares `.rejects.toThrow` as void; capture the rejection.
    const failure = await Promise.allSettled([
      readZone(ORGANIZATIONS.invalidZone),
    ]).then(([settlement]): unknown =>
      settlement.status === "fulfilled" ? null : settlement.reason,
    );
    expect(failure).toMatchObject({
      message: expect.stringContaining("Mars/Olympus_Mons is unknown"),
    });
  });
});
