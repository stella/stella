import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import * as v from "valibot";

import { createTestClock } from "@stll/test-kit";

import {
  member,
  organizationSsoDomain,
  scimManagedConnection,
  scimManagedCredential,
  scimUser,
  session,
  user,
} from "@/api/db/auth-schema";
import {
  auditLogs,
  desktopEditSessions,
  entities,
  entityVersions,
  mcpConnectors,
  mcpOAuthState,
  mcpUserConnections,
  properties,
  sharepointConnections,
  sharepointOAuthState,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import {
  createOrganizationScimToken,
  revokeOrganizationScimToken,
} from "@/api/lib/auth/scim-management";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { subscribeUser } from "@/api/lib/sse";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import { apiApp } from "@/api/server";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import { signInHuman } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  addMember,
  createOrganization,
  unique,
} from "@/api/tests/helpers/sso-identity-provider";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: every test signs people in by email code and drives SCIM requests
// through the real auth stack on an in-process database.
setDefaultTimeout(120_000);

let db: TestDatabase;
const clock = createTestClock();
const HOUR_MS = 3_600_000;

beforeAll(async () => {
  db = await initAgentAuthTestDb();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCIM_PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

const scimErrorSchema = v.object({
  status: v.string(),
  scimType: v.optional(v.string()),
  detail: v.optional(v.string()),
});
const scimUserSchema = v.object({ id: v.string() });
const scimListSchema = v.object({ Resources: v.array(scimUserSchema) });

type Directory = {
  owner: HumanBrowser;
  organizationId: SafeId<"organization">;
  domain: string;
  token: string;
  connectionId: string;
};

/** An organization with one DNS-verified domain and a SCIM token. */
const createDirectory = async (
  label: string,
  ownerEmail?: (domain: string) => string,
): Promise<Directory> => {
  const domain = `${label}-${unique()}.test`;
  const owner = await signInHuman(
    ownerEmail?.(domain) ?? `scim-owner-${unique()}@stella.dev`,
  );
  const organizationId = brandPersistedOrganizationId(
    (await createOrganization(owner, label)).id,
  );
  await db.insert(organizationSsoDomain).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    domain,
    verificationToken: `stella-sso-verify=${unique()}`,
    verifiedAt: new Date(clock.now()),
  });
  const created = await createOrganizationScimToken({
    organizationId,
    actorId: owner.userId,
  });
  const token = Result.isOk(created)
    ? created.value.bearerToken
    : panic(created.error.message);
  const [connection] = await db
    .select({ connectionId: scimManagedConnection.connectionId })
    .from(scimManagedConnection)
    .where(
      and(
        eq(scimManagedConnection.provisioningDomainId, organizationId),
        eq(scimManagedConnection.status, "active"),
      ),
    );
  return {
    owner,
    organizationId,
    domain,
    token,
    connectionId:
      connection?.connectionId ?? panic("The SCIM token has no connection"),
  };
};

type ScimMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A SCIM client that hands its requests to `send`. */
const scimClient =
  (send: (request: Request) => Promise<Response>) =>
  async (token: string, method: ScimMethod, path: string, body?: unknown) =>
    await send(
      new Request(getAuthEndpointUrl(`scim/v2/${path}`), {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/scim+json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

/** Straight to the Better Auth handler. */
const scimRequest = scimClient(
  async (request) => await sendAuthRequest(getAuth(), request),
);

const userResource = (
  email: string,
  options: { active?: boolean; externalId?: string } = {},
) => ({
  schemas: [SCIM_USER_SCHEMA],
  userName: email,
  emails: [{ value: email, primary: true, type: "work" }],
  name: { givenName: "Fixture", familyName: "Person" },
  active: options.active ?? true,
  ...(options.externalId === undefined
    ? {}
    : { externalId: options.externalId }),
});

const createScimUser = async (
  directory: Directory,
  email: string,
  options: { active?: boolean } = {},
) => {
  const response = await scimRequest(
    directory.token,
    "POST",
    "Users",
    userResource(email, options),
  );
  expect(response.status).toBe(201);
  const { id } = v.parse(scimUserSchema, await response.json());
  const [row] = await db
    .select({ userId: scimUser.userId })
    .from(scimUser)
    .where(eq(scimUser.id, id));
  return {
    scimId: id,
    userId: row?.userId ?? panic("SCIM create stored no SCIM User"),
  };
};

const patchEmail = async (
  directory: Directory,
  scimId: string,
  email: string,
) =>
  await scimRequest(directory.token, "PATCH", `Users/${scimId}`, {
    schemas: [SCIM_PATCH_SCHEMA],
    Operations: [
      {
        op: "replace",
        path: "emails",
        value: [{ value: email, primary: true, type: "work" }],
      },
    ],
  });

const patchActive = async (
  directory: Directory,
  scimId: string,
  active: boolean,
) =>
  await scimRequest(directory.token, "PATCH", `Users/${scimId}`, {
    schemas: [SCIM_PATCH_SCHEMA],
    Operations: [{ op: "replace", path: "active", value: active }],
  });

const expectScimRefusal = async (
  response: Response,
  scimType: "invalidValue" | "mutability",
) => {
  expect(response.status).toBe(400);
  expect(v.parse(scimErrorSchema, await response.json())).toMatchObject({
    status: "400",
    scimType,
  });
};

const emailOf = async (userId: string) =>
  (
    await db.select({ email: user.email }).from(user).where(eq(user.id, userId))
  ).at(0)?.email;

type Membership = { organizationId: string; role: string };

/** Ids compare by code unit; the order only has to be stable. */
const byOrganizationId = (a: Membership, b: Membership) =>
  a.organizationId < b.organizationId ? -1 : 1;

const membershipsOf = async (userId: string) =>
  (
    await db
      .select({ organizationId: member.organizationId, role: member.role })
      .from(member)
      .where(eq(member.userId, userId))
  ).toSorted(byOrganizationId);

/** Reads a stream to its end; a stream left open never returns. */
const streamEnded = async (reader: {
  read: () => Promise<{ done: boolean }>;
}): Promise<boolean> => {
  const { done } = await reader.read();
  return done || (await streamEnded(reader));
};

/** The member's connector authorizations in one organization, per table. */
const connectorRowsOf = async (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
) => ({
  mcpUserConnections: await db.$count(
    mcpUserConnections,
    and(
      eq(mcpUserConnections.organizationId, organizationId),
      eq(mcpUserConnections.userId, userId),
    ),
  ),
  mcpOAuthState: await db.$count(
    mcpOAuthState,
    and(
      eq(mcpOAuthState.organizationId, organizationId),
      eq(mcpOAuthState.userId, userId),
    ),
  ),
  sharepointConnections: await db.$count(
    sharepointConnections,
    and(
      eq(sharepointConnections.organizationId, organizationId),
      eq(sharepointConnections.userId, userId),
    ),
  ),
  sharepointOAuthState: await db.$count(
    sharepointOAuthState,
    and(
      eq(sharepointOAuthState.organizationId, organizationId),
      eq(sharepointOAuthState.userId, userId),
    ),
  ),
});

/** What an administrator's removal ends: open desktop work, connector access, sessions, streams. */
/** Whether the member holds an open desktop editing session. */
type DesktopWork = "open-session" | "none";

const seedMemberState = async (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
  desktopWork: DesktopWork,
) => {
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  const propertyId = createSafeId<"property">();
  const desktopSessionId = createSafeId<"desktopEditSession">();
  const connectorId = createSafeId<"mcpConnector">();
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "SCIM matter",
    reference: workspaceId,
  });
  await db.insert(workspaceMembers).values({ workspaceId, userId });
  await db
    .insert(entities)
    .values({ id: entityId, workspaceId, kind: "task", name: "Draft" });
  await db
    .insert(entityVersions)
    .values({ id: versionId, workspaceId, entityId });
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "Desktop file",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
    status: "fresh",
  });
  if (desktopWork === "open-session") {
    await db.insert(desktopEditSessions).values({
      id: desktopSessionId,
      workspaceId,
      entityId,
      propertyId,
      baseVersionId: versionId,
      createdBy: userId,
      fileType: "docx",
      fileName: "fixture.docx",
      checkpointFileId: createSafeId<"userFile">(),
      sessionTokenHash: randomBytes(32).toString("hex"),
      tokenExpiresAt: new Date(clock.now() + HOUR_MS),
    });
  }
  await db.insert(mcpConnectors).values({
    id: connectorId,
    organizationId,
    slug: connectorId,
    displayName: "Fixture connector",
    description: "Fixture",
    url: "https://example.test/mcp",
    authType: "oauth2",
  });
  await db.insert(mcpUserConnections).values({
    id: createSafeId<"mcpUserConnection">(),
    organizationId,
    connectorId,
    userId,
    status: "connected",
  });
  await db.insert(mcpOAuthState).values({
    state: Bun.randomUUIDv7(),
    organizationId,
    connectorId,
    userId,
    codeVerifier: "fixture",
    redirectUri: "https://example.test/callback",
    resourceUrl: "https://example.test/mcp",
    authorizationServerUrl: "https://example.test",
  });
  await db.insert(sharepointConnections).values({
    id: createSafeId<"sharepointConnection">(),
    organizationId,
    userId,
    accessTokenEncrypted: Buffer.from("fixture"),
    accessTokenIv: Buffer.from("fixture"),
    status: "connected",
    scope: "Files.Read.All Sites.Read.All",
  });
  await db.insert(sharepointOAuthState).values({
    state: Bun.randomUUIDv7(),
    organizationId,
    userId,
    codeVerifier: "fixture",
    redirectUri: "https://example.test/callback",
  });
  await db.insert(session).values({
    id: Bun.randomUUIDv7(),
    token: `scim-session-${unique()}`,
    userId,
    activeOrganizationId: organizationId,
    expiresAt: new Date(clock.now() + HOUR_MS),
    createdAt: new Date(clock.now()),
    updatedAt: new Date(clock.now()),
  });
  const stream = subscribeUser({
    organizationId,
    holder: { id: `scim-${unique()}`, kind: "session" },
    signal: new AbortController().signal,
    userId,
  }).getReader();
  expect(await connectorRowsOf(organizationId, userId)).toEqual({
    mcpUserConnections: 1,
    mcpOAuthState: 1,
    sharepointConnections: 1,
    sharepointOAuthState: 1,
  });
  return {
    desktopSession: desktopWork === "open-session" ? desktopSessionId : null,
    stream,
  };
};

/** The audit rows a member removal wrote in the organization. */
const removalAuditRows = async (organizationId: SafeId<"organization">) =>
  await db
    .select({
      resourceType: auditLogs.resourceType,
      userId: auditLogs.userId,
      performerType: auditLogs.performerType,
      performerId: auditLogs.performerId,
      performerName: auditLogs.performerName,
      triggerUserId: auditLogs.triggerUserId,
    })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, organizationId),
        eq(auditLogs.triggerSource, "membership_removal"),
      ),
    );

type RemovalAuditRow = Awaited<ReturnType<typeof removalAuditRows>>[number];

/** Who a removal audit row says acted. */
const recordedActor = ({
  userId,
  performerType,
  performerId,
  performerName,
  triggerUserId,
}: RemovalAuditRow) => ({
  userId,
  performerType,
  performerId,
  performerName,
  triggerUserId,
});

const expectOffboarded = async (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
  seeded: Awaited<ReturnType<typeof seedMemberState>>,
) => {
  expect(
    await db.$count(
      member,
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    ),
  ).toBe(0);
  if (seeded.desktopSession !== null) {
    expect(
      await db
        .select({ status: desktopEditSessions.status })
        .from(desktopEditSessions)
        .where(eq(desktopEditSessions.id, seeded.desktopSession)),
    ).toEqual([{ status: "cancelled" }]);
  }
  expect(await connectorRowsOf(organizationId, userId)).toEqual({
    mcpUserConnections: 0,
    mcpOAuthState: 0,
    sharepointConnections: 0,
    sharepointOAuthState: 0,
  });
  expect(
    await db.$count(
      session,
      and(
        eq(session.userId, userId),
        eq(session.activeOrganizationId, organizationId),
      ),
    ),
  ).toBe(0);
  // Events queued before the stream closed are read first.
  expect(await streamEnded(seeded.stream)).toBe(true);
};

describe("SCIM provisioning boundaries", () => {
  test("creates users only inside the organization's verified domains and writes nothing otherwise", async () => {
    const directory = await createDirectory("scim-create");
    const pendingDomain = `scim-pending-${unique()}.test`;
    await db.insert(organizationSsoDomain).values({
      id: Bun.randomUUIDv7(),
      organizationId: directory.organizationId,
      domain: pendingDomain,
      verificationToken: `stella-sso-verify=${unique()}`,
      verifiedAt: null,
    });

    const inside = `inside-${unique()}@${directory.domain}`;
    const { userId } = await createScimUser(directory, inside);
    expect(await emailOf(userId)).toBe(inside);
    expect(await membershipsOf(userId)).toEqual([
      { organizationId: directory.organizationId, role: "member" },
    ]);

    for (const outside of [
      `outside-${unique()}@other-firm-${unique()}.test`,
      `pending-${unique()}@${pendingDomain}`,
    ]) {
      await expectScimRefusal(
        await scimRequest(
          directory.token,
          "POST",
          "Users",
          userResource(outside),
        ),
        "invalidValue",
      );
      expect(await db.$count(user, eq(user.email, outside))).toBe(0);
      expect(
        await db.$count(scimUser, eq(scimUser.primaryEmail, outside)),
      ).toBe(0);
    }
  });

  test("an email changes only within the verified domains, by PATCH and by PUT", async () => {
    const directory = await createDirectory("scim-rename");
    const original = `rename-${unique()}@${directory.domain}`;
    const { scimId, userId } = await createScimUser(directory, original);

    const renamed = `renamed-${unique()}@${directory.domain}`;
    expect((await patchEmail(directory, scimId, renamed)).status).toBe(200);
    expect(await emailOf(userId)).toBe(renamed);

    const outside = `rename-${unique()}@elsewhere-${unique()}.test`;
    await expectScimRefusal(
      await patchEmail(directory, scimId, outside),
      "invalidValue",
    );
    await expectScimRefusal(
      await scimRequest(
        directory.token,
        "PUT",
        `Users/${scimId}`,
        userResource(outside),
      ),
      "invalidValue",
    );
    expect(await emailOf(userId)).toBe(renamed);
    expect(
      await db
        .select({ primaryEmail: scimUser.primaryEmail })
        .from(scimUser)
        .where(eq(scimUser.id, scimId)),
    ).toEqual([{ primaryEmail: renamed }]);
  });

  test("never changes the email of a user who belongs to another organization", async () => {
    const directory = await createDirectory("scim-shared");
    const other = await createDirectory("scim-other");
    const email = `shared-${unique()}@${directory.domain}`;
    const { scimId, userId } = await createScimUser(directory, email);
    await addMember(db, other.organizationId, userId);

    await expectScimRefusal(
      await patchEmail(
        directory,
        scimId,
        `moved-${unique()}@${directory.domain}`,
      ),
      "mutability",
    );
    expect(await emailOf(userId)).toBe(email);
    expect(await membershipsOf(userId)).toEqual(
      [
        { organizationId: directory.organizationId, role: "member" },
        { organizationId: other.organizationId, role: "member" },
      ].toSorted(byOrganizationId),
    );
  });

  test("loses control of an email its owner confirmed while outside the organization", async () => {
    const directory = await createDirectory("scim-proven");
    const email = `proven-${unique()}@${directory.domain}`;
    const { scimId, userId } = await createScimUser(directory, email, {
      active: false,
    });
    expect(await membershipsOf(userId)).toEqual([]);
    // The person confirmed the address with an emailed code.
    await db
      .update(user)
      .set({ emailVerified: true })
      .where(eq(user.id, userId));

    await expectScimRefusal(
      await patchEmail(
        directory,
        scimId,
        `taken-${unique()}@${directory.domain}`,
      ),
      "mutability",
    );
    expect(await emailOf(userId)).toBe(email);
  });

  test("a token reaches only its own organization's users", async () => {
    const directoryA = await createDirectory("scim-tenant-a");
    const directoryB = await createDirectory("scim-tenant-b");
    const { scimId: userOfB, userId } = await createScimUser(
      directoryB,
      `tenant-${unique()}@${directoryB.domain}`,
    );

    for (const response of [
      await scimRequest(directoryA.token, "GET", `Users/${userOfB}`),
      await patchActive(directoryA, userOfB, false),
      await scimRequest(
        directoryA.token,
        "PUT",
        `Users/${userOfB}`,
        userResource(`tenant-${unique()}@${directoryA.domain}`),
      ),
      await scimRequest(directoryA.token, "DELETE", `Users/${userOfB}`),
    ]) {
      expect(response.status).toBe(404);
    }
    const listed = v.parse(
      scimListSchema,
      await (await scimRequest(directoryA.token, "GET", "Users")).json(),
    );
    expect(listed.Resources.map(({ id }) => id)).not.toContain(userOfB);
    expect(await membershipsOf(userId)).toEqual([
      { organizationId: directoryB.organizationId, role: "member" },
    ]);
  });

  test("revoked and expired tokens are refused", async () => {
    const revoked = await createDirectory("scim-revoked");
    const [credential] = await db
      .select({ credentialId: scimManagedCredential.credentialId })
      .from(scimManagedCredential)
      .where(eq(scimManagedCredential.createdBy, revoked.owner.userId));
    const revocation = await revokeOrganizationScimToken({
      organizationId: revoked.organizationId,
      credentialId: credential?.credentialId ?? panic("no SCIM credential"),
      actorId: revoked.owner.userId,
    });
    expect(Result.isOk(revocation)).toBe(true);
    expect((await scimRequest(revoked.token, "GET", "Users")).status).toBe(401);

    const expired = await createDirectory("scim-expired");
    await db
      .update(scimManagedCredential)
      .set({ expiresAt: new Date(clock.now() - 60_000) })
      .where(eq(scimManagedCredential.createdBy, expired.owner.userId));
    expect((await scimRequest(expired.token, "GET", "Users")).status).toBe(401);
  });
});

describe("SCIM deprovisioning", () => {
  test("deactivation removes the member the way an administrator does, and memberships elsewhere survive", async () => {
    const directory = await createDirectory("scim-deactivate");
    const other = await createDirectory("scim-keeps");
    const email = `leaver-${unique()}@${directory.domain}`;
    const { scimId, userId: rawUserId } = await createScimUser(
      directory,
      email,
    );
    const userId = brandPersistedUserId(rawUserId);
    await addMember(db, other.organizationId, userId);
    const seeded = await seedMemberState(
      directory.organizationId,
      userId,
      "open-session",
    );

    expect((await patchActive(directory, scimId, false)).status).toBe(200);

    await expectOffboarded(directory.organizationId, userId, seeded);
    expect(await membershipsOf(userId)).toEqual([
      { organizationId: other.organizationId, role: "member" },
    ]);
    expect(await emailOf(userId)).toBe(email);
  });

  test("deleting the SCIM User offboards the same way", async () => {
    const directory = await createDirectory("scim-delete");
    const { scimId, userId: rawUserId } = await createScimUser(
      directory,
      `deleted-${unique()}@${directory.domain}`,
    );
    const userId = brandPersistedUserId(rawUserId);
    const seeded = await seedMemberState(
      directory.organizationId,
      userId,
      "open-session",
    );

    expect(
      (await scimRequest(directory.token, "DELETE", `Users/${scimId}`)).status,
    ).toBe(204);

    await expectOffboarded(directory.organizationId, userId, seeded);
  });

  test("a directory removal is recorded as the connection that authenticated it", async () => {
    const directory = await createDirectory("scim-audit");
    // A newer, retired connection someone else created stays out of the record.
    const formerCreator = mintAuthProviderId<"user">();
    const retiredAt = new Date(clock.now() + HOUR_MS);
    const retiredConnectionId = `scim-retired-${unique()}`;
    await db.insert(scimManagedConnection).values({
      id: Bun.randomUUIDv7(),
      creationRequestId: `scim-retired-request-${unique()}`,
      connectionId: retiredConnectionId,
      provisioningDomainId: directory.organizationId,
      status: "decommissioned",
      revision: 1,
      createdAt: retiredAt,
      createdBy: formerCreator,
      decommissionedAt: retiredAt,
    });
    const { scimId, userId: rawUserId } = await createScimUser(
      directory,
      `recorded-${unique()}@${directory.domain}`,
    );
    const userId = brandPersistedUserId(rawUserId);
    const seeded = await seedMemberState(
      directory.organizationId,
      userId,
      "open-session",
    );

    expect((await patchActive(directory, scimId, false)).status).toBe(200);

    await expectOffboarded(directory.organizationId, userId, seeded);
    const rows = await removalAuditRows(directory.organizationId);
    expect(rows.map(({ resourceType }) => resourceType)).toEqual(
      expect.arrayContaining([
        AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
        AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      ]),
    );
    expect(rows.map(recordedActor)).toEqual(
      rows.map(() => ({
        userId: TENANT_SYSTEM_ACTOR.scimDirectory,
        performerType: "service",
        performerId: directory.connectionId,
        performerName: null,
        triggerUserId: null,
      })),
    );
    const named = rows.flatMap((row) => [
      row.userId,
      row.performerId,
      row.triggerUserId,
    ]);
    expect(named).not.toContain(directory.owner.userId);
    expect(named).not.toContain(formerCreator);
    expect(named).not.toContain(retiredConnectionId);
  });

  test("deprovisioning an owner is refused and changes nothing", async () => {
    const directory = await createDirectory(
      "scim-owner",
      (domain) => `owner-${unique()}@${domain}`,
    );
    // The IdP links the owner's existing, verified account.
    const { scimId } = await createScimUser(directory, directory.owner.email);
    const ownerMembership = [
      { organizationId: directory.organizationId, role: "owner" },
    ];

    await expectScimRefusal(
      await patchActive(directory, scimId, false),
      "mutability",
    );
    await expectScimRefusal(
      await scimRequest(directory.token, "DELETE", `Users/${scimId}`),
      "mutability",
    );
    expect(await membershipsOf(directory.owner.userId)).toEqual(
      ownerMembership,
    );
    expect(
      await db
        .select({ active: scimUser.active })
        .from(scimUser)
        .where(eq(scimUser.id, scimId)),
    ).toEqual([{ active: true }]);
  });
});

describe("SCIM through the API routes", () => {
  const api = serveForTest(apiApp);
  afterAll(async () => {
    await api.stop();
  });
  const apiScimRequest = scimClient(
    async (request) => await api.fetch(request),
  );

  // Routing: the user holds no membership, so no removal runs. A member's
  // deactivation is covered through the handler above.
  test("the API hands a SCIM PATCH with active false to the plugin", async () => {
    const directory = await createDirectory("scim-route-patch");
    const { scimId } = await createScimUser(
      directory,
      `routed-${unique()}@${directory.domain}`,
      { active: false },
    );

    const patched = await apiScimRequest(
      directory.token,
      "PATCH",
      `Users/${scimId}`,
      {
        schemas: [SCIM_PATCH_SCHEMA],
        Operations: [
          { op: "replace", path: "active", value: false },
          { op: "replace", path: "displayName", value: "Routed Person" },
        ],
      },
    );
    expect(patched.status).toBe(200);
    expect(patched.headers.get("content-type")).toContain(
      "application/scim+json",
    );
    expect(
      await db
        .select({ active: scimUser.active, displayName: scimUser.displayName })
        .from(scimUser)
        .where(eq(scimUser.id, scimId)),
    ).toEqual([{ active: false, displayName: "Routed Person" }]);
  });

  // Through the API each request also runs under the request statement
  // ceiling, so these removals carry the member's full offboarding.
  test("a SCIM DELETE offboards the member through the API", async () => {
    const directory = await createDirectory("scim-route-delete");
    const { scimId, userId: rawUserId } = await createScimUser(
      directory,
      `routed-${unique()}@${directory.domain}`,
    );
    const userId = brandPersistedUserId(rawUserId);
    const seeded = await seedMemberState(
      directory.organizationId,
      userId,
      "none",
    );

    const removed = await apiScimRequest(
      directory.token,
      "DELETE",
      `Users/${scimId}`,
    );
    expect(removed.status).toBe(204);
    expect(await db.$count(scimUser, eq(scimUser.id, scimId))).toBe(0);
    await expectOffboarded(directory.organizationId, userId, seeded);
  });

  test("an administrator's removal offboards the member through the API", async () => {
    const directory = await createDirectory("scim-route-admin");
    const { userId: rawUserId } = await createScimUser(
      directory,
      `removed-${unique()}@${directory.domain}`,
    );
    const userId = brandPersistedUserId(rawUserId);
    const seeded = await seedMemberState(
      directory.organizationId,
      userId,
      "open-session",
    );
    await directory.owner.setActiveOrganization(directory.organizationId);
    const [membership] = await db
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.organizationId, directory.organizationId),
          eq(member.userId, userId),
        ),
      );

    const headers = directory.owner.headers();
    headers.set("content-type", "application/json");
    headers.set("origin", new URL(env.FRONTEND_URL).origin);
    const removed = await api.fetch(
      new Request(getAuthEndpointUrl("organization/remove-member"), {
        method: "POST",
        headers,
        body: JSON.stringify({
          organizationId: directory.organizationId,
          memberIdOrEmail: membership?.id ?? panic("no membership to remove"),
        }),
      }),
    );
    expect(removed.status).toBe(200);
    await expectOffboarded(directory.organizationId, userId, seeded);
    const rows = await removalAuditRows(directory.organizationId);
    expect(rows.map(({ resourceType }) => resourceType)).toEqual(
      expect.arrayContaining([
        AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
        AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      ]),
    );
    expect(rows.map(recordedActor)).toEqual(
      rows.map(() => ({
        userId: directory.owner.userId,
        performerType: "user",
        performerId: directory.owner.userId,
        performerName: null,
        triggerUserId: null,
      })),
    );
  });

  test("updates and removals stay limited to the SCIM subtree", async () => {
    for (const path of ["get-session", "organization/update"]) {
      for (const method of ["PUT", "PATCH", "DELETE"] as const) {
        const response = await api.fetch(
          new Request(getAuthEndpointUrl(path), { method }),
        );
        expect({ path, method, status: response.status }).toEqual({
          path,
          method,
          status: 405,
        });
        expect(response.headers.get("allow")).toBe("GET, POST");
      }
    }
  });
});
