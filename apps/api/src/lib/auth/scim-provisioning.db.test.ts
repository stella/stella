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
  apikey,
  member,
  organizationSsoDomain,
  scimManagedConnection,
  scimManagedCredential,
  scimUser,
  session,
  user,
} from "@/api/db/auth-schema";
import {
  agentSkillLawMemberSettings,
  auditLogs,
  billingDraftUserSettings,
  chatAgentPermissions,
  chatBrowserSiteGrants,
  chatThreadReaderStates,
  chatThreads,
  clipboardPinEnvelopes,
  desktopEditSessions,
  desktopPresence,
  entities,
  entityVersions,
  flowRuns,
  flowRunSteps,
  mcpConnectors,
  mcpOAuthState,
  mcpUserConnections,
  outboundActions,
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
import { revokeOrganizationScimToken } from "@/api/lib/auth/scim-management";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  MACHINE_API_KEY_CONFIG_ID,
  machineApiKeyMetadataSchema,
} from "@/api/lib/machine-api-key-config";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { subscribeUser } from "@/api/lib/sse";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import { apiApp } from "@/api/server";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  createDirectory,
  SCIM_PATCH_SCHEMA,
  scimClient,
  scimRequest,
  userResource,
} from "@/api/tests/helpers/scim-directory";
import type { Directory } from "@/api/tests/helpers/scim-directory";
import { addMember, unique } from "@/api/tests/helpers/sso-identity-provider";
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

const scimErrorSchema = v.object({
  status: v.string(),
  scimType: v.optional(v.string()),
  detail: v.optional(v.string()),
});
const scimUserSchema = v.object({ id: v.string() });
const scimListSchema = v.object({ Resources: v.array(scimUserSchema) });

const createScimUser = async (
  directory: Directory,
  email: string,
  options: { active?: boolean; externalId?: string } = {},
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

const patchUser = async (
  directory: Directory,
  scimId: string,
  operations: readonly Record<string, unknown>[],
) =>
  await scimRequest(directory.token, "PATCH", `Users/${scimId}`, {
    schemas: [SCIM_PATCH_SCHEMA],
    Operations: operations,
  });

const replaceEmails = (email: string) => ({
  op: "replace",
  path: "emails",
  value: [{ value: email, primary: true, type: "work" }],
});

type AddressRequest = {
  form: string;
  /** Sends `address` for the person, with a value for `active`. */
  send: (
    directory: Directory,
    scimId: string,
    address: string,
  ) => Promise<Response>;
};

const patchForm = (
  form: string,
  operations: (address: string) => readonly Record<string, unknown>[],
): AddressRequest => ({
  form,
  send: async (directory, scimId, address) =>
    await patchUser(directory, scimId, operations(address)),
});

const CORE_USER = "urn:ietf:params:scim:schemas:core:2.0:User";

const DEACTIVATIONS: readonly AddressRequest[] = [
  patchForm("a PATCH naming active last", (address) => [
    replaceEmails(address),
    { op: "replace", path: "userName", value: address },
    { op: "replace", path: "active", value: false },
  ]),
  patchForm("a PATCH naming active first, as text", (address) => [
    { op: "Replace", path: "active", value: "False" },
    { op: "Replace", path: "emails[primary eq true].value", value: address },
  ]),
  patchForm("a PATCH selecting the work address", (address) => [
    { op: "add", path: "Active", value: [false] },
    { op: "replace", path: 'emails[type eq "work"].value', value: address },
  ]),
  patchForm("a PATCH without paths", (address) => [
    {
      op: "replace",
      value: {
        ACTIVE: "false",
        UserName: address,
        emails: [{ value: address, primary: true, type: "work" }],
      },
    },
  ]),
  patchForm("a PATCH with qualified names", (address) => [
    { op: "replace", path: `${CORE_USER}:active`, value: false },
    {
      op: "replace",
      path: `${CORE_USER}:emails`,
      value: [{ value: address, primary: true, type: "work" }],
    },
  ]),
  patchForm("a PATCH that activates, then deactivates", (address) => [
    { op: "replace", path: "active", value: true },
    replaceEmails(address),
    { op: "replace", value: { active: false } },
  ]),
  {
    form: "a PUT with emails",
    send: async (directory, scimId, address) =>
      await scimRequest(
        directory.token,
        "PUT",
        `Users/${scimId}`,
        userResource(address, { active: false }),
      ),
  },
  {
    form: "a PUT with a user name alone",
    send: async (directory, scimId, address) =>
      await scimRequest(directory.token, "PUT", `Users/${scimId}`, {
        schemas: [CORE_USER],
        userName: address,
        active: "False",
      }),
  },
];

const STAYS_ACTIVE: readonly AddressRequest[] = [
  patchForm("a PATCH that names no active", (address) => [
    { op: "replace", path: "displayName", value: "Renamed" },
    replaceEmails(address),
  ]),
  patchForm("a PATCH that deactivates, then activates", (address) => [
    { op: "replace", path: "active", value: false },
    replaceEmails(address),
    { op: "replace", value: { active: "True" } },
  ]),
  patchForm("a PATCH that deactivates, then removes active", (address) => [
    { op: "replace", path: "active", value: false },
    replaceEmails(address),
    { op: "remove", path: "active" },
  ]),
  {
    form: "a PUT",
    send: async (directory, scimId, address) =>
      await scimRequest(
        directory.token,
        "PUT",
        `Users/${scimId}`,
        userResource(address),
      ),
  },
];

type DirectoryPerson = {
  scimId: string;
  userId: string;
  externalId: string;
  email: string;
};

const provisionPerson = async (
  directory: Directory,
): Promise<DirectoryPerson> => {
  const externalId = `ext-${unique()}`;
  const email = `person-${unique()}@${directory.domain}`;
  const created = await createScimUser(directory, email, { externalId });
  return { ...created, externalId, email };
};

/** As signing in with an emailed code leaves the account. */
const confirmAddress = async (userId: string) => {
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, userId));
};

const makeOwner = async ({ organizationId }: Directory, userId: string) => {
  await db
    .update(member)
    .set({ role: "owner" })
    .where(
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    );
};

/** Everything a directory's request may write about a person. */
const storedPerson = async (userId: string) => ({
  account: await db
    .select({
      email: user.email,
      emailVerified: user.emailVerified,
      name: user.name,
    })
    .from(user)
    .where(eq(user.id, userId)),
  resources: await db
    .select()
    .from(scimUser)
    .where(eq(scimUser.userId, userId)),
  memberships: await membershipsOf(userId),
});

/** The address changes the organization's log holds. */
const addressAuditRows = async (organizationId: SafeId<"organization">) =>
  (
    await db
      .select({
        changes: auditLogs.changes,
        metadata: auditLogs.metadata,
        userId: auditLogs.userId,
        performerType: auditLogs.performerType,
        performerId: auditLogs.performerId,
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          eq(auditLogs.triggerSource, "directory_provisioning"),
        ),
      )
  ).filter(({ changes }) => changes !== null);

type AddressChange = {
  form: string;
  /** Leaves the person where the request finds them, a member again. */
  prepare?: (directory: Directory, person: DirectoryPerson) => Promise<void>;
  send: (
    directory: Directory,
    person: DirectoryPerson,
    address: string,
  ) => Promise<Response>;
};

const postAgain: AddressChange["send"] = async (
  { token },
  { externalId },
  address,
) =>
  await scimRequest(
    token,
    "POST",
    "Users",
    userResource(address, { externalId }),
  );

/** Every request that can give a person another address. */
const ADDRESS_CHANGES: readonly AddressChange[] = [
  {
    form: "a PATCH of emails",
    send: async (directory, { scimId }, address) =>
      await patchUser(directory, scimId, [replaceEmails(address)]),
  },
  {
    form: "a PATCH of the primary address",
    send: async (directory, { scimId }, address) =>
      await patchUser(directory, scimId, [
        {
          op: "replace",
          path: "emails[primary eq true].value",
          value: address,
        },
      ]),
  },
  {
    form: "a PATCH without a path",
    send: async (directory, { scimId }, address) =>
      await patchUser(directory, scimId, [
        {
          op: "replace",
          value: { emails: [{ value: address, primary: true, type: "work" }] },
        },
      ]),
  },
  {
    form: "a PUT with emails",
    send: async (directory, { scimId, externalId }, address) =>
      await scimRequest(
        directory.token,
        "PUT",
        `Users/${scimId}`,
        userResource(address, { externalId }),
      ),
  },
  {
    form: "a PUT with a user name alone",
    send: async (directory, { scimId, externalId }, address) =>
      await scimRequest(directory.token, "PUT", `Users/${scimId}`, {
        schemas: [CORE_USER],
        userName: address,
        externalId,
        active: true,
      }),
  },
  {
    form: "a POST for an inactive person",
    prepare: async (directory, { scimId, userId }) => {
      expect((await patchActive(directory, scimId, false)).status).toBe(200);
      await addMember(db, directory.organizationId, userId);
    },
    send: postAgain,
  },
  {
    form: "a POST after a DELETE",
    prepare: async (directory, { scimId, userId }) => {
      const deleted = await scimRequest(
        directory.token,
        "DELETE",
        `Users/${scimId}`,
      );
      expect(deleted.status).toBe(204);
      await addMember(db, directory.organizationId, userId);
    },
    send: postAgain,
  },
];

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

const memberTables = {
  agentSkillLawMemberSettings,
  billingDraftUserSettings,
  desktopPresence,
  agentPermissions: chatAgentPermissions,
  siteGrants: chatBrowserSiteGrants,
  readerStates: chatThreadReaderStates,
  mcpUserConnections,
  mcpOAuthState,
  sharepointConnections,
  sharepointOAuthState,
};
const expectedMemberCounts = (count: 0 | 1) =>
  Object.fromEntries(Object.keys(memberTables).map((name) => [name, count]));

const memberStateOf = async (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
) => {
  const counts = await Promise.all(
    Object.entries(memberTables).map(
      async ([name, table]) =>
        [
          name,
          await db.$count(
            table,
            and(
              eq(table.organizationId, organizationId),
              eq(table.userId, userId),
            ),
          ),
        ] as const,
    ),
  );
  return {
    counts: Object.fromEntries(counts),
    sessions: await db.$count(
      session,
      and(
        eq(session.userId, userId),
        eq(session.activeOrganizationId, organizationId),
      ),
    ),
  };
};

const retainedState = {
  sessions: 1,
  counts: expectedMemberCounts(1),
  runs: [{ run: "pending" as const, step: "pending" as const }],
  keys: [{ enabled: true }],
  actions: [{ status: "pending" as const }],
};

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
  await db.insert(clipboardPinEnvelopes).values({
    organizationId,
    userId,
    ciphertext: Buffer.alloc(32),
  });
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
  const keyId = Bun.randomUUIDv7();
  await db.insert(apikey).values({
    id: keyId,
    configId: MACHINE_API_KEY_CONFIG_ID,
    referenceId: userId,
    key: `fixture-${keyId}`,
    metadata: JSON.stringify(
      v.parse(machineApiKeyMetadataSchema, {
        organizationId,
        scopes: ["stella:read"],
      }),
    ),
  });
  const chatThreadId = createSafeId<"chatThread">();
  const actionId = createSafeId<"outboundAction">();
  await db.insert(chatThreads).values({
    id: chatThreadId,
    organizationId,
    userId,
    title: "Prepared message",
  });
  await db.insert(agentSkillLawMemberSettings).values({
    organizationId,
    userId,
    answer: "agreed",
    answeredAt: new Date("2026-01-01T00:00:00Z"),
  });
  await db.insert(billingDraftUserSettings).values({ organizationId, userId });
  await db.insert(desktopPresence).values({
    organizationId,
    userId,
    desktopId: Bun.randomUUIDv7(),
    protocol: 1,
    version: "1.0.0",
  });
  await db.insert(chatAgentPermissions).values({
    id: createSafeId<"chatAgentPermission">(),
    organizationId,
    userId,
    harness: "antigravity",
    subjectType: "web_search",
    subjectKey: "",
  });
  await db.insert(chatBrowserSiteGrants).values({
    id: createSafeId<"chatBrowserSiteGrant">(),
    organizationId,
    userId,
    origin: "https://example.test",
  });
  await db.insert(chatThreadReaderStates).values({
    threadId: chatThreadId,
    organizationId,
    userId,
    pinnedAt: new Date(clock.now()),
  });
  await db.insert(outboundActions).values({
    id: actionId,
    organizationId,
    userId,
    chatThreadId,
    kind: "email.send",
    status: "pending",
    previewEncrypted: Buffer.from("fixture"),
    previewIv: Buffer.alloc(12),
    previewHash: "a".repeat(64),
    expiresAt: new Date(clock.now() + HOUR_MS),
  });
  const runId = createSafeId<"flowRun">();
  const review = {
    kind: "review-gate",
    name: "Review",
    instructions: "Review the draft",
  } as const;
  await db.insert(flowRuns).values({
    id: runId,
    workspaceId,
    status: "pending",
    definitionSnapshot: { name: "Draft review", steps: [review] },
    triggerSource: { type: "manual", userId },
  });
  await db.insert(flowRunSteps).values({
    id: createSafeId<"flowRunStep">(),
    workspaceId,
    runId,
    index: 0,
    kind: review.kind,
    status: "pending",
  });
  const readState = async () => ({
    runs: await db
      .select({ run: flowRuns.status, step: flowRunSteps.status })
      .from(flowRuns)
      .innerJoin(flowRunSteps, eq(flowRunSteps.runId, flowRuns.id))
      .where(eq(flowRuns.id, runId)),
    ...(await memberStateOf(organizationId, userId)),
    keys: await db
      .select({ enabled: apikey.enabled })
      .from(apikey)
      .where(eq(apikey.id, keyId)),
    actions: await db
      .select({ status: outboundActions.status })
      .from(outboundActions)
      .where(eq(outboundActions.id, actionId)),
  });
  const stream = subscribeUser({
    organizationId,
    holder: { id: `scim-${unique()}`, kind: "session" },
    signal: new AbortController().signal,
    userId,
  }).getReader();
  expect(await readState()).toEqual(retainedState);
  return {
    readState,
    desktopSession: desktopWork === "open-session" ? desktopSessionId : null,
    stream,
  };
};

const seedOtherMembership = async (userId: SafeId<"user">) => {
  const { organizationId } = await createDirectory("scim-keeps");
  await addMember(db, organizationId, userId);
  const { stream, readState } = await seedMemberState(
    organizationId,
    userId,
    "none",
  );
  await stream.cancel();
  return { organizationId, readState };
};

/** The audit rows a member removal wrote in the organization. */
const removalAuditRows = async (organizationId: SafeId<"organization">) =>
  await db
    .select({
      resourceType: auditLogs.resourceType,
      metadata: auditLogs.metadata,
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
  expect(
    await db.$count(
      clipboardPinEnvelopes,
      and(
        eq(clipboardPinEnvelopes.organizationId, organizationId),
        eq(clipboardPinEnvelopes.userId, userId),
      ),
    ),
  ).toBe(0);
  if (seeded.desktopSession !== null) {
    expect(
      await db
        .select({ status: desktopEditSessions.status })
        .from(desktopEditSessions)
        .where(eq(desktopEditSessions.id, seeded.desktopSession)),
    ).toEqual([{ status: "revoked" }]);
  }
  expect(await seeded.readState()).toEqual({
    sessions: 0,
    counts: expectedMemberCounts(0),
    runs: [{ run: "cancelled", step: "skipped" }],
    keys: [{ enabled: false }],
    actions: [],
  });
  const audit = await removalAuditRows(organizationId);
  expect(audit.map(({ metadata }) => metadata)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        change: "member-billing-draft-settings-cleared",
        userId,
      }),
      expect.objectContaining({ change: "member-presence-cleared", userId }),
    ]),
  );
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

  test.each(ADDRESS_CHANGES)(
    "$form corrects an address until the person confirms it, never an owner's",
    async ({ prepare, send }) => {
      const directory = await createDirectory("scim-address");
      const { organizationId, domain } = directory;

      const unconfirmed = await provisionPerson(directory);
      await prepare?.(directory, unconfirmed);
      const corrected = `corrected-${unique()}@${domain}`;
      expect((await send(directory, unconfirmed, corrected)).ok).toBe(true);
      expect((await storedPerson(unconfirmed.userId)).account).toMatchObject([
        { email: corrected, emailVerified: false },
      ]);
      const recorded: Awaited<ReturnType<typeof addressAuditRows>> = [
        {
          changes: { email: { old: unconfirmed.email, new: corrected } },
          metadata: {
            change: "member-email-changed",
            userId: unconfirmed.userId,
          },
          userId: TENANT_SYSTEM_ACTOR.scimDirectory,
          performerType: "service",
          performerId: directory.connectionId,
        },
      ];
      expect(await addressAuditRows(organizationId)).toEqual(recorded);

      for (const { decide, detail } of [
        { decide: confirmAddress, detail: "has confirmed their email address" },
        {
          decide: async (userId: string) => await makeOwner(directory, userId),
          detail: "is an owner of the organization",
        },
      ]) {
        const person = await provisionPerson(directory);
        await prepare?.(directory, person);
        await decide(person.userId);
        const before = await storedPerson(person.userId);

        // A directory repeats what was refused on its next run.
        for (let run = 0; run < 2; run++) {
          const refused = await send(
            directory,
            person,
            `other-${unique()}@${domain}`,
          );
          expect(refused.status).toBe(400);
          expect(await refused.json()).toMatchObject({
            scimType: "mutability",
            detail: expect.stringContaining(detail),
          });
        }
        expect(await storedPerson(person.userId)).toEqual(before);
      }
      expect(await addressAuditRows(organizationId)).toEqual(recorded);
    },
  );

  test("a confirmed address stays when the person is not a member", async () => {
    const directory = await createDirectory("scim-proven");
    const email = `proven-${unique()}@${directory.domain}`;
    const { scimId, userId } = await createScimUser(directory, email, {
      active: false,
    });
    expect(await membershipsOf(userId)).toEqual([]);
    await confirmAddress(userId);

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

  test("a confirmed address in other capitals is no change, and the rest of the request applies", async () => {
    const directory = await createDirectory("scim-spelling");
    const person = await provisionPerson(directory);
    await confirmAddress(person.userId);

    for (const [index, spelling] of [
      person.email.toUpperCase(),
      person.email.replace("person-", "Person-"),
    ].entries()) {
      const name = `Renamed ${index}`;
      const response = await patchUser(directory, person.scimId, [
        replaceEmails(spelling),
        { op: "replace", path: "displayName", value: name },
      ]);
      expect(response.status).toBe(200);
      expect((await storedPerson(person.userId)).account).toEqual([
        { email: person.email, emailVerified: true, name },
      ]);
    }
    expect(await addressAuditRows(directory.organizationId)).toEqual([]);
  });

  test("a refused address holds up neither the person's removal nor other people", async () => {
    const directory = await createDirectory("scim-refused");
    const { domain } = directory;
    const confirmed = await provisionPerson(directory);
    const colleague = await provisionPerson(directory);
    await confirmAddress(confirmed.userId);
    const refused = `refused-${unique()}@${domain}`;
    const corrected = `corrected-${unique()}@${domain}`;

    const [kept, changed] = await Promise.all([
      patchEmail(directory, confirmed.scimId, refused),
      patchEmail(directory, colleague.scimId, corrected),
    ]);
    await expectScimRefusal(kept, "mutability");
    expect(changed.status).toBe(200);
    expect(await emailOf(colleague.userId)).toBe(corrected);

    const removed = await patchUser(directory, confirmed.scimId, [
      replaceEmails(refused),
      { op: "replace", path: "active", value: false },
    ]);
    expect(removed.status).toBe(200);
    expect(await membershipsOf(confirmed.userId)).toEqual([]);
    expect((await storedPerson(confirmed.userId)).account).toMatchObject([
      { email: confirmed.email, emailVerified: true },
    ]);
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

  test("deactivating by PUT answers another organization's token, and no token, as for an unknown person", async () => {
    const holder = await createDirectory("scim-tenant-holder");
    const caller = await createDirectory("scim-tenant-caller");
    const email = `held-${unique()}@${holder.domain}`;
    const { scimId, userId } = await createScimUser(holder, email);
    const stored = async () => ({
      account: await db.select().from(user).where(eq(user.id, userId)),
      resource: await db.select().from(scimUser).where(eq(scimUser.id, scimId)),
      memberships: await membershipsOf(userId),
    });
    const before = await stored();
    expect(before.memberships).toEqual([
      { organizationId: holder.organizationId, role: "member" },
    ]);
    const unauthenticated = scimClient(async (request) => {
      request.headers.delete("authorization");
      return await sendAuthRequest(getAuth(), request);
    });
    const unknownId = `unknown-${unique()}`;
    const body = userResource(`caller-${unique()}@${caller.domain}`, {
      active: false,
    });

    for (const [send, status] of [
      [scimRequest, 404],
      [unauthenticated, 401],
    ] as const) {
      const answer = async (id: string) => {
        const response = await send(caller.token, "PUT", `Users/${id}`, body);
        return {
          status: response.status,
          text: (await response.text()).replaceAll(id, "<id>"),
        };
      };
      const answered = await answer(scimId);
      expect(answered.status).toBe(status);
      expect(answered).toEqual(await answer(unknownId));
      expect(answered.text).not.toContain(email);
      expect(answered.text).not.toContain(userId);
    }
    expect(await stored()).toEqual(before);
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
      recordAuditEvent: auditRecorderDouble(),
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
    const email = `leaver-${unique()}@${directory.domain}`;
    const { scimId, userId: rawUserId } = await createScimUser(
      directory,
      email,
    );
    const userId = brandPersistedUserId(rawUserId);
    const seeded = await seedMemberState(
      directory.organizationId,
      userId,
      "open-session",
    );

    const retained = await seedOtherMembership(userId);
    expect((await patchActive(directory, scimId, false)).status).toBe(200);
    // With no remaining active directory source, Better Auth signs out all
    // sessions, including those in independently joined organizations.
    expect(await retained.readState()).toEqual({
      ...retainedState,
      sessions: 0,
    });

    await expectOffboarded(directory.organizationId, userId, seeded);
    expect(await membershipsOf(userId)).toEqual([
      { organizationId: retained.organizationId, role: "member" },
    ]);
    expect(await emailOf(userId)).toBe(email);
  });

  test("deactivation removes the member when the request also names an address it may not set", async () => {
    const directory = await createDirectory("scim-leaver-shared");
    const email = `leaver-${unique()}@${directory.domain}`;
    const { scimId, userId: rawUserId } = await createScimUser(
      directory,
      email,
    );
    const userId = brandPersistedUserId(rawUserId);
    const seeded = await seedMemberState(
      directory.organizationId,
      userId,
      "open-session",
    );
    const retained = await seedOtherMembership(userId);

    const response = await patchUser(directory, scimId, [
      replaceEmails(`moved-${unique()}@${directory.domain}`),
      { op: "replace", path: "active", value: false },
    ]);

    expect(response.status).toBe(200);
    await expectOffboarded(directory.organizationId, userId, seeded);
    expect(await membershipsOf(userId)).toEqual([
      { organizationId: retained.organizationId, role: "member" },
    ]);
    expect(await emailOf(userId)).toBe(email);
  });

  test.each(DEACTIVATIONS)(
    "$form removes the member and keeps the stored address",
    async ({ send }) => {
      const directory = await createDirectory("scim-leaver-form");
      const colleague = await createScimUser(
        directory,
        `colleague-${unique()}@${directory.domain}`,
      );
      const taken =
        (await emailOf(colleague.userId)) ?? panic("the colleague is missing");
      for (const next of [`left-${unique()}@elsewhere.test`, taken]) {
        const email = `leaver-${unique()}@${directory.domain}`;
        const { scimId, userId } = await createScimUser(directory, email);
        const kept = {
          userName: `employee-${unique()}`,
          emails: [
            { value: email, type: "work", primary: true },
            { value: `alias-${email}`, type: "other", primary: false },
          ],
          active: false,
        };
        const described = await scimRequest(
          directory.token,
          "PUT",
          `Users/${scimId}`,
          {
            schemas: [CORE_USER],
            ...kept,
            active: true,
          },
        );
        expect(described.status).toBe(200);

        const response = await send(directory, scimId, next);

        expect(response.status).toBe(200);
        expect(await membershipsOf(userId)).toEqual([]);
        expect(await emailOf(userId)).toBe(email);
        expect(await response.json()).toMatchObject(kept);
        const read = await scimRequest(
          directory.token,
          "GET",
          `Users/${scimId}`,
        );
        expect(await read.json()).toMatchObject(kept);
      }
    },
  );

  test.each(STAYS_ACTIVE)(
    "$form leaves the member active: an address it may not set refuses everything, another is set",
    async ({ send }) => {
      const directory = await createDirectory("scim-stays");
      const colleague = await createScimUser(
        directory,
        `colleague-${unique()}@${directory.domain}`,
      );
      const taken =
        (await emailOf(colleague.userId)) ?? panic("the colleague is missing");
      const { scimId, userId } = await createScimUser(
        directory,
        `stays-${unique()}@${directory.domain}`,
      );
      const stored = async () => ({
        account: await db
          .select({
            email: user.email,
            emailVerified: user.emailVerified,
            name: user.name,
          })
          .from(user)
          .where(eq(user.id, userId)),
        resource: await db
          .select()
          .from(scimUser)
          .where(eq(scimUser.id, scimId)),
        memberships: await membershipsOf(userId),
      });
      const before = await stored();
      expect(before.memberships).toEqual([
        { organizationId: directory.organizationId, role: "member" },
      ]);

      await expectScimRefusal(
        await send(directory, scimId, `left-${unique()}@elsewhere.test`),
        "invalidValue",
      );
      expect((await send(directory, scimId, taken)).status).toBe(409);
      expect(await stored()).toEqual(before);

      const allowed = `allowed-${unique()}@${directory.domain}`;
      expect((await send(directory, scimId, allowed)).status).toBe(200);
      expect(await emailOf(userId)).toBe(allowed);
      expect(await membershipsOf(userId)).toEqual(before.memberships);
    },
  );

  test("deactivating an owner stays refused when the request also names an address", async () => {
    const directory = await createDirectory("scim-owner-address");
    const email = `owner-${unique()}@${directory.domain}`;
    const { scimId, userId } = await createScimUser(directory, email);
    await db
      .update(member)
      .set({ role: "owner" })
      .where(
        and(
          eq(member.organizationId, directory.organizationId),
          eq(member.userId, userId),
        ),
      );

    for (const { send } of DEACTIVATIONS) {
      await expectScimRefusal(
        await send(directory, scimId, `left-${unique()}@elsewhere.test`),
        "mutability",
      );
    }

    expect(await membershipsOf(userId)).toEqual([
      { organizationId: directory.organizationId, role: "owner" },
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
        AUDIT_RESOURCE_TYPE.FLOW_RUN,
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
      {
        active: false,
      },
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
    const retained = await seedOtherMembership(userId);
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
    expect(await retained.readState()).toEqual(retainedState);
    expect(await membershipsOf(userId)).toEqual([
      { organizationId: retained.organizationId, role: "member" },
    ]);
    const rows = await removalAuditRows(directory.organizationId);
    expect(rows.map(({ resourceType }) => resourceType)).toEqual(
      expect.arrayContaining([
        AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
        AUDIT_RESOURCE_TYPE.FLOW_RUN,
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
