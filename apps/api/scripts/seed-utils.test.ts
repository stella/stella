import { expect, test } from "bun:test";

import { MARKETING_LOCALE_ACCOUNTS } from "@stll/playwright-tools/marketing-locales";

import { DEFAULT_ORG_ID, globalSeedId, seedId, seedIdFor } from "./seed-utils";

const LABEL = "case-law-source-cz-ns";
const unscoped = { namespace: undefined, organizationId: undefined };

// A locale firm's run resolves the shared corpus the primary run wrote, so a
// shared row's id must not move with the run's namespace.
test("a shared row's id is the same from every organization's run", () => {
  const primary = globalSeedId(LABEL);
  const localeFirm = {
    namespace: undefined,
    organizationId: MARKETING_LOCALE_ACCOUNTS.cs.organizationId,
  };

  expect(seedIdFor(unscoped, LABEL)).toBe(primary);
  expect(
    seedIdFor({ namespace: "  ", organizationId: DEFAULT_ORG_ID }, LABEL),
  ).toBe(primary);
  expect(seedIdFor(localeFirm, LABEL)).not.toBe(primary);
  expect(seedIdFor(localeFirm, LABEL)).toBe(
    seedIdFor(
      {
        namespace: `org:${MARKETING_LOCALE_ACCOUNTS.cs.organizationId}`,
        organizationId: undefined,
      },
      LABEL,
    ),
  );
  // An explicit namespace takes precedence over the organization.
  expect(
    seedIdFor(
      { namespace: "org:test-org-stella-dev-sk", organizationId: "ignored" },
      LABEL,
    ),
  ).toBe(
    seedIdFor(
      { namespace: "org:test-org-stella-dev-sk", organizationId: undefined },
      LABEL,
    ),
  );
});

test("seedId scopes ids by the environment the seed CLI was started with", () => {
  expect(seedId(LABEL)).toBe(
    seedIdFor(
      {
        namespace: process.env["STELLA_SEED_ID_NAMESPACE"],
        organizationId: process.env["STELLA_SEED_ORG_ID"],
      },
      LABEL,
    ),
  );
});
