import { expect, test } from "bun:test";

import type { CountedCourtVocabulary } from "@/api/handlers/case-law/decisions/shelf-courts";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import { resolveCourtFilter } from "@/api/mcp/case-law-court-filter";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const COURT = "Najvyšší súd";
/** The cache is per country and per process; no other test reads this one through it. */
const COUNTRY = "SVK";

test("counts not current keep the filter as sent with filter_unread and are never cached; current counts are read on the next call and cached", async () => {
  const answers: CountedCourtVocabulary[] = [
    { status: "stale" },
    { status: "building" },
    { status: "current", courts: [COURT] },
  ];
  let reads = 0;
  const { safeDb, scopedDb } = createScopedDbMock({});
  const context = authorizedMcpContextForTest({
    accessibleWorkspaceIds: [],
    accessibleWorkspaceIdSet: new Set(),
    accessibleWorkspaceStatusById: new Map(),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_1"),
    recordAuditEvent: asTestRaw(async () => undefined),
    safeDb,
    scopedDb,
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    testDependencies: {
      readCountedCaseLawCourtVocabulary: async () => {
        const answer = answers.at(Math.min(reads, answers.length - 1));
        reads += 1;
        return await Promise.resolve(answer ?? { status: "building" as const });
      },
    },
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });
  const resolve = async () =>
    await resolveCourtFilter({ context, country: COUNTRY, court: COURT });

  for (const read of [1, 2]) {
    // db-await-in-loop: each call must read again; the order is the point.
    const unread = await resolve();
    expect(unread.court).toBe(COURT);
    expect(unread.warnings.map(({ code }) => code)).toEqual(["filter_unread"]);
    expect(reads).toBe(read);
  }

  const current = await resolve();
  expect(reads).toBe(3);
  expect(current.court).toBe(COURT);
  expect(current.warnings.map(({ code }) => code)).not.toContain(
    "filter_unread",
  );

  await resolve();
  expect(reads).toBe(3);
});
