import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { inArray } from "drizzle-orm";
import type { JWTPayload } from "jose";

import { organization, user } from "@/api/db/auth-schema";
import type { rootDb } from "@/api/db/root";
import { oauthGrantRevocations } from "@/api/db/schema";
import {
  admitMcpSession,
  extractMcpSession,
} from "@/api/lib/auth/oauth-grant-admission";
import { McpTokenVerificationError } from "@/api/mcp/errors";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type AdmissionDatabase = Pick<typeof rootDb, "select">;

const ISSUED_AT = Date.UTC(2026, 9, 1, 9) / 1000;
const CLIENT = "client-reader";
const GRANT = "grant-1";

const organizationId = mintAuthProviderId<"organization">();
const otherOrganizationId = mintAuthProviderId<"organization">();
const userId = mintAuthProviderId<"user">();
const otherUserId = mintAuthProviderId<"user">();

let db: TestDatabase;

// timeout: migrate the PGlite database.
beforeAll(async () => {
  db = await getTestDb();
  await db.insert(organization).values(
    [organizationId, otherOrganizationId].map((id) => ({
      id,
      name: "Linden Chambers",
      slug: id,
      createdAt: new Date(0),
    })),
  );
  await db.insert(user).values(
    [userId, otherUserId].map((id) => ({
      id,
      name: "Marta Lind",
      email: `${id}@stella.dev`,
      emailVerified: true,
    })),
  );
}, 120_000);
afterEach(async () => {
  await db
    .delete(oauthGrantRevocations)
    .where(
      inArray(oauthGrantRevocations.organizationId, [
        organizationId,
        otherOrganizationId,
      ]),
    );
});
afterAll(releaseTestDb);

const revoke = async (
  revocation: Partial<typeof oauthGrantRevocations.$inferInsert>,
) => {
  await db.insert(oauthGrantRevocations).values({
    organizationId,
    userId,
    oauthClientId: CLIENT,
    grantId: GRANT,
    revokedAt: new Date((ISSUED_AT + 60) * 1000),
    ...revocation,
  });
};

const admit = async (grantId?: string) => {
  const admitted = await admitMcpSession(
    {
      userId,
      organizationId,
      scopes: ["stella:read"],
      credential: {
        type: "oauth_client",
        clientId: CLIENT,
        issuedAt: ISSUED_AT,
        ...(grantId === undefined ? {} : { grantId }),
      },
    },
    { db: asTestRaw<AdmissionDatabase>(db) },
  );
  return admitted.isOk() ? "admitted" : admitted.error.message;
};

const REFUSED = "Invalid or expired token";

describe("a disconnected app's token", () => {
  test("is admitted while nothing was disconnected", async () => {
    expect(await admit(GRANT)).toBe("admitted");
    expect(await admit()).toBe("admitted");
  });

  // A token that names its grant follows that grant only, whenever it was
  // issued. One that names none falls to every disconnection since five
  // seconds before it was issued.
  test.each([
    { name: "its own grant", revocation: {}, named: REFUSED, unnamed: REFUSED },
    {
      name: "its own grant, long before",
      revocation: { revokedAt: new Date(0) },
      named: REFUSED,
      unnamed: "admitted",
    },
    {
      name: "another grant of the app",
      revocation: { grantId: "grant-2" },
      named: "admitted",
      unnamed: REFUSED,
    },
    {
      name: "five seconds before it was issued",
      revocation: { revokedAt: new Date((ISSUED_AT - 5) * 1000) },
      named: REFUSED,
      unnamed: REFUSED,
    },
    {
      name: "six seconds before it was issued",
      revocation: { revokedAt: new Date((ISSUED_AT - 6) * 1000) },
      named: REFUSED,
      unnamed: "admitted",
    },
    {
      name: "another app",
      revocation: { oauthClientId: "client-other" },
      named: "admitted",
      unnamed: "admitted",
    },
    {
      name: "another person's",
      revocation: { userId: otherUserId },
      named: "admitted",
      unnamed: "admitted",
    },
    {
      name: "in another organization",
      revocation: { organizationId: otherOrganizationId },
      named: "admitted",
      unnamed: "admitted",
    },
  ])("disconnected: $name", async ({ revocation, named, unnamed }) => {
    await revoke(revocation);
    expect(await admit(GRANT)).toBe(named);
    expect(await admit()).toBe(unnamed);
  });

  // Disconnecting an app ends that app only; these name none.
  test.each([
    { credential: { type: "agent_run", runId: "run-1" } },
    { credential: { type: "delegated_user" } },
    {},
  ] as const)("leaves a session without an app as it is: %j", async (own) => {
    await revoke({});
    const session = { userId, organizationId, scopes: ["stella:read"], ...own };

    const admitted = await admitMcpSession(session, {
      db: asTestRaw<AdmissionDatabase>(db),
    });

    expect(admitted.isOk() && admitted.value).toEqual(session);
  });

  test("is not admitted while disconnections cannot be read", async () => {
    const admitted = await admitMcpSession(
      {
        userId,
        organizationId,
        scopes: [],
        credential: {
          type: "oauth_client",
          clientId: CLIENT,
          issuedAt: ISSUED_AT,
        },
      },
      {
        db: asTestRaw<AdmissionDatabase>({
          select: () => {
            throw new TypeError("connection lost");
          },
        }),
      },
    );
    expect(admitted.isErr() && admitted.error).toBeInstanceOf(
      McpTokenVerificationError,
    );
  });
});

describe("what a token's claims prove", () => {
  const member = { sub: "user-1", org_id: "org-1" };
  const app = { ...member, client_id: CLIENT, iat: ISSUED_AT };
  const run = {
    ...member,
    purpose: "agent-run",
    run_id: "run-1",
    workspace_ids: ["matter-1"],
  };
  const read = (claims: JWTPayload) => {
    const session = extractMcpSession(claims);
    return session.isOk() ? session.value : session.error.message;
  };

  test.each([
    {
      name: "no person",
      claims: { ...app, sub: "" },
      message: "Token missing sub claim",
    },
    {
      name: "an empty organization",
      claims: { ...app, org_id: "" },
      message: "Token missing org_id claim",
    },
    {
      name: "an organization that is no text",
      claims: { ...app, org_id: 7 },
      message: "Token missing org_id claim",
    },
    {
      name: "an app without an issue time",
      claims: { ...member, client_id: CLIENT },
      message: "Token missing iat claim",
    },
    {
      name: "an app with a fractional issue time",
      claims: { ...app, iat: 1.5 },
      message: "Token missing iat claim",
    },
    {
      name: "an empty membership",
      claims: { ...app, member_id: "" },
      message: "Token has invalid member_id claim",
    },
    {
      name: "a membership that is no text",
      claims: { ...app, member_id: 7 },
      message: "Token has invalid member_id claim",
    },
    {
      name: "matters that are no list",
      claims: { ...app, workspace_ids: "matter-1" },
      message: "Token has invalid workspace_ids claim",
    },
    {
      name: "a matter with an empty id",
      claims: { ...app, workspace_ids: ["matter-1", ""] },
      message: "Token has invalid workspace_ids claim",
    },
    {
      name: "a run with an empty id",
      claims: { ...run, run_id: "" },
      message: "Agent-run token missing run_id claim",
    },
    {
      name: "a run whose id is no text",
      claims: { ...run, run_id: 7 },
      message: "Agent-run token missing run_id claim",
    },
  ])("refused: $name", ({ claims, message }) => {
    expect(read(claims)).toBe(message);
  });

  test("an app's token carries its grant, session, issuer, membership and matters", () => {
    expect(
      read({
        ...app,
        scope: "stella:read  stella:search",
        stella_grant_id: GRANT,
        sid: "session-1",
        stella_auto_connect_issuer: "issuer-1",
        member_id: "member-1",
        workspace_ids: [],
      }),
    ).toEqual({
      userId: "user-1",
      organizationId: "org-1",
      scopes: ["stella:read", "stella:search"],
      memberId: "member-1",
      // An empty list opens no matter; it must not read as "not limited".
      workspaceIds: [],
      credential: {
        type: "oauth_client",
        clientId: CLIENT,
        grantId: GRANT,
        grantSessionId: "session-1",
        autoConnectIssuerId: "issuer-1",
        issuedAt: ISSUED_AT,
      },
    });
  });

  test("an empty client id names no app", () => {
    expect(read({ ...app, client_id: "" })).toEqual({
      userId: "user-1",
      organizationId: "org-1",
      scopes: [],
      credential: { type: "delegated_user" },
    });
  });

  test("empty or malformed optional claims name no session, issuer or scope", () => {
    expect(
      read({
        ...app,
        scope: ["stella:read"],
        sid: "",
        stella_auto_connect_issuer: "",
      }),
    ).toEqual({
      userId: "user-1",
      organizationId: "org-1",
      scopes: [],
      credential: {
        type: "oauth_client",
        clientId: CLIENT,
        issuedAt: ISSUED_AT,
      },
    });
  });
});
