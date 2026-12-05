import { panic } from "better-result";
import { expect, test } from "bun:test";

import type { ScopedDb } from "@/api/db/safe-db";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import { NO_REGISTRY_WEB_SEARCH } from "@/api/lib/business-registries/dispatch";
import { lookupBusinessRegistryShared } from "@/api/lib/business-registries/registry-lookup";

const noDatabase: ScopedDb = async () =>
  panic("This test must not reach the database");

test("a facility filter on a register without facility search is refused before its credentials", async () => {
  const result = await lookupBusinessRegistryShared({
    observer: "unobserved",
    permit: grantThirdPartyOutboundPermit(),
    scopedDb: noDatabase,
    organizationId: toSafeId<"organization">("org_1"),
    // A register that needs credentials no organisation here configured.
    registry: "companies-house",
    q: "00000006",
    facility: { city: "Lhotice" },
    executeLookup: async () => panic("The lookup must not run"),
    loadWebSearch: NO_REGISTRY_WEB_SEARCH,
  });
  expect(result.isErr()).toBe(true);
  expect(result.isErr() ? result.error : null).toMatchObject({
    status: 400,
    code: "validation_error",
    message: "'facility' is not supported by registry 'companies-house'",
  });
});
