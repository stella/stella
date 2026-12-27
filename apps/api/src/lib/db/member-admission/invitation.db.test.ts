import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, asc, eq } from "drizzle-orm";

import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import {
  invitation,
  member,
  organizationMemberRemoval,
  organizationSsoPendingMember,
  session,
  user,
} from "@/api/db/auth-schema";
import { agentSkills, auditLogs } from "@/api/db/schema";
import { env } from "@/api/env";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { leaveOrganization } from "@/api/lib/auth/organization-member-removal";
import type { SafeId } from "@/api/lib/branded-types";
import { forgetAccountRemovals } from "@/api/lib/db/member-admission/administrator-removal";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import {
  createHumanSession,
  signInHuman,
} from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { unique } from "@/api/tests/helpers/sso-identity-provider";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: every test signs people in by email code through the real auth
// stack on an in-process database.
setDefaultTimeout(120_000);

let db: TestDatabase;

beforeAll(async () => {
  db = await initAgentAuthTestDb();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

type Firm = { owner: HumanBrowser; organizationId: SafeId<"organization"> };

const createFirm = async (): Promise<Firm> => {
  const { browser, organizationId } = await createHumanSession({
    email: `owner-${unique()}@stella.dev`,
    orgName: "Invitations",
    orgSlugPrefix: "invitations",
  });
  return {
    owner: browser,
    organizationId: brandPersistedOrganizationId(organizationId),
  };
};

const post = async (browser: HumanBrowser, path: string, body: object) =>
  await sendAuthRequest(
    getAuth(),
    new Request(getAuthEndpointUrl(path), {
      method: "POST",
      headers: {
        cookie: browser.cookieHeader(),
        "content-type": "application/json",
        origin: new URL(env.FRONTEND_URL).origin,
      },
      body: JSON.stringify(body),
    }),
  );

const invite = async (
  { owner, organizationId }: Firm,
  body: { email: string; role: "admin" | "member"; resend?: true },
) => {
  const response = await post(owner, "organization/invite-member", {
    organizationId,
    ...body,
  });
  expect(response.status).toBe(200);
  const [row] = await db
    .select({ id: invitation.id })
    .from(invitation)
    .where(
      and(
        eq(invitation.organizationId, organizationId),
        eq(invitation.email, body.email),
      ),
    );
  return row?.id ?? panic("The invitation was not stored");
};

const statusOf = async (invitationId: string) =>
  (
    await db
      .select({ status: invitation.status })
      .from(invitation)
      .where(eq(invitation.id, invitationId))
  ).at(0)?.status;

const membershipOf = async ({ organizationId }: Firm, userId: SafeId<"user">) =>
  (
    await db
      .select({ id: member.id, role: member.role })
      .from(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
        ),
      )
  ).at(0);

/** The organization's own entries about its members, oldest first. */
const memberEntriesOf = async ({ organizationId }: Firm) =>
  (
    await db
      .select({ userId: auditLogs.userId, metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(eq(auditLogs.organizationId, organizationId))
      .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id))
  ).filter(({ metadata }) =>
    /^(?:member|invitation)-/u.test(String(metadata?.["change"])),
  );

test("a person who accepts an invitation starts like every other new member", async () => {
  const firm = await createFirm();
  const person = await signInHuman(`invited-${unique()}@stella.dev`);
  await db.insert(organizationSsoPendingMember).values({
    id: Bun.randomUUIDv7(),
    organizationId: firm.organizationId,
    userId: person.userId,
    email: person.email,
    name: "Jana Malá",
    status: "pending",
    reason: "admin_approval",
  });
  const invitationId = await invite(firm, {
    email: person.email,
    role: "admin",
  });

  const accepted = await post(person, "organization/accept-invitation", {
    invitationId,
  });

  expect(accepted.status).toBe(200);
  expect(await statusOf(invitationId)).toBe("accepted");
  const membership = await membershipOf(firm, person.userId);
  expect(membership?.role).toBe("admin");
  const skills = await db
    .select({ id: agentSkills.id })
    .from(agentSkills)
    .where(
      and(
        eq(agentSkills.organizationId, firm.organizationId),
        eq(agentSkills.userId, person.userId),
      ),
    );
  expect(skills).toHaveLength(STARTER_SKILLS.length);
  expect(
    await db.$count(
      organizationSsoPendingMember,
      and(
        eq(organizationSsoPendingMember.organizationId, firm.organizationId),
        eq(organizationSsoPendingMember.status, "pending"),
      ),
    ),
  ).toBe(0);
  expect((await memberEntriesOf(firm)).slice(1)).toEqual([
    {
      userId: person.userId,
      metadata: expect.objectContaining({
        change: "member-added",
        route: "invitation",
        memberId: membership?.id,
        userId: person.userId,
      }),
    },
    {
      userId: person.userId,
      metadata: expect.objectContaining({
        change: "invitation-accepted",
        invitationId,
        memberId: membership?.id,
        role: "admin",
        memberRole: "admin",
      }),
    },
  ]);
});

test("a member who accepts an invitation to a higher role keeps their role, and the answer and the log name both", async () => {
  const firm = await createFirm();
  const person = await signInHuman(`already-${unique()}@stella.dev`);
  const invitationId = await invite(firm, {
    email: person.email,
    role: "admin",
  });
  await getAuth().api.addMember({
    body: {
      organizationId: firm.organizationId,
      userId: person.userId,
      role: "member",
    },
    headers: firm.owner.headers(),
  });

  const accepted = await post(person, "organization/accept-invitation", {
    invitationId,
  });

  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toMatchObject({
    invitation: { role: "admin" },
    member: { role: "member" },
  });
  expect(await statusOf(invitationId)).toBe("accepted");
  expect((await membershipOf(firm, person.userId))?.role).toBe("member");
  expect((await memberEntriesOf(firm)).at(-1)?.metadata).toMatchObject({
    change: "invitation-accepted",
    invitationId,
    role: "admin",
    memberRole: "member",
  });
});

test("an invitation that was accepted, declined or cancelled can no longer be changed", async () => {
  const firm = await createFirm();
  const person = await signInHuman(`settled-${unique()}@stella.dev`);
  const invitationId = await invite(firm, {
    email: person.email,
    role: "member",
  });
  const accepted = await post(person, "organization/accept-invitation", {
    invitationId,
  });
  expect(accepted.status).toBe(200);

  const cancelled = await post(firm.owner, "organization/cancel-invitation", {
    invitationId,
  });

  expect(cancelled.status).toBe(400);
  expect(await statusOf(invitationId)).toBe("accepted");
});

test("the audit log names who invited, invited again, cancelled and declined", async () => {
  const firm = await createFirm();
  const person = await signInHuman(`declining-${unique()}@stella.dev`);
  const declined = await invite(firm, { email: person.email, role: "member" });
  await invite(firm, { email: person.email, role: "member", resend: true });
  const rejected = await post(person, "organization/reject-invitation", {
    invitationId: declined,
  });
  expect(rejected.status).toBe(200);

  const cancelled = await invite(firm, {
    email: `cancelled-${unique()}@stella.dev`,
    role: "admin",
  });
  const cancellation = await post(
    firm.owner,
    "organization/cancel-invitation",
    {
      invitationId: cancelled,
    },
  );
  expect(cancellation.status).toBe(200);

  const entries = (await memberEntriesOf(firm)).map(({ userId, metadata }) => ({
    userId,
    change: metadata?.["change"],
    invitationId: metadata?.["invitationId"],
    role: metadata?.["role"],
  }));
  const by = firm.owner.userId;
  expect(entries).toEqual([
    {
      userId: by,
      change: "invitation-created",
      invitationId: declined,
      role: "member",
    },
    {
      userId: by,
      change: "invitation-resent",
      invitationId: declined,
      role: "member",
    },
    {
      userId: person.userId,
      change: "invitation-rejected",
      invitationId: declined,
      role: "member",
    },
    {
      userId: by,
      change: "invitation-created",
      invitationId: cancelled,
      role: "admin",
    },
    {
      userId: by,
      change: "invitation-cancelled",
      invitationId: cancelled,
      role: "admin",
    },
  ]);
});

/** The browser once its short-lived copy of the account has expired. */
const withoutSessionCopy = (browser: HumanBrowser): HumanBrowser => ({
  ...browser,
  cookieHeader: () =>
    browser
      .cookieHeader()
      .split("; ")
      .filter((cookie) => !cookie.includes("session_data"))
      .join("; "),
});

const accept = async (person: HumanBrowser, invitationId: string) =>
  (
    await post(withoutSessionCopy(person), "organization/accept-invitation", {
      invitationId,
    })
  ).status;

const joinedMember = async (firm: Firm) => {
  const person = await signInHuman(`member-${unique()}@stella.dev`);
  await getAuth().api.addMember({
    body: {
      organizationId: firm.organizationId,
      userId: person.userId,
      role: "member",
    },
    headers: firm.owner.headers(),
  });
  return person;
};

const removeByAdministrator = async (firm: Firm, person: HumanBrowser) => {
  const response = await post(firm.owner, "organization/remove-member", {
    organizationId: firm.organizationId,
    memberIdOrEmail:
      (await membershipOf(firm, person.userId))?.id ??
      panic("Nobody to remove"),
  });
  expect(response.status).toBe(200);
  expect(await membershipOf(firm, person.userId)).toBeUndefined();
};

const removalsOf = async ({ organizationId }: Firm) =>
  await db
    .select({
      userId: organizationMemberRemoval.userId,
      removedBy: organizationMemberRemoval.removedBy,
    })
    .from(organizationMemberRemoval)
    .where(eq(organizationMemberRemoval.organizationId, organizationId));

/** Gives the account another address, as confirming a change of address does. */
const changeAddress = async (userId: SafeId<"user">, email: string) => {
  await db.update(user).set({ email }).where(eq(user.id, userId));
};

describe("after an administrator removed a member", () => {
  test("an invitation from before is gone, and one sent right after lets them back in", async () => {
    const firm = await createFirm();
    const person = await signInHuman(`member-${unique()}@stella.dev`);
    const before = await invite(firm, { email: person.email, role: "admin" });
    await getAuth().api.addMember({
      body: {
        organizationId: firm.organizationId,
        userId: person.userId,
        role: "member",
      },
      headers: firm.owner.headers(),
    });
    await removeByAdministrator(firm, person);

    expect(await statusOf(before)).toBeUndefined();
    expect(await accept(person, before)).toBe(400);
    expect(await membershipOf(firm, person.userId)).toBeUndefined();
    expect(await removalsOf(firm)).toEqual([
      { userId: person.userId, removedBy: firm.owner.userId },
    ]);

    const response = await post(firm.owner, "organization/invite-member", {
      organizationId: firm.organizationId,
      email: person.email,
      role: "member",
    });
    expect(response.status).toBe(200);
    const [after] = await db
      .select({ id: invitation.id })
      .from(invitation)
      .where(
        and(
          eq(invitation.organizationId, firm.organizationId),
          eq(invitation.email, person.email),
          eq(invitation.status, "pending"),
        ),
      );

    expect(
      await accept(person, after?.id ?? panic("No invitation was stored")),
    ).toBe(200);
    expect((await membershipOf(firm, person.userId))?.role).toBe("member");
    expect(await removalsOf(firm)).toEqual([]);
  });

  test("an open invitation to an address they had before lets them in only once it is sent again", async () => {
    const firm = await createFirm();
    const person = await joinedMember(firm);
    const oldAddress = `old-${unique()}@stella.dev`;
    const invitationId = await invite(firm, {
      email: oldAddress,
      role: "member",
    });
    await removeByAdministrator(firm, person);
    await changeAddress(person.userId, oldAddress);

    expect(await statusOf(invitationId)).toBe("pending");
    expect(await accept(person, invitationId)).toBe(400);
    expect(await membershipOf(firm, person.userId)).toBeUndefined();
    expect(await removalsOf(firm)).toHaveLength(1);
    expect(await statusOf(invitationId)).toBe("pending");

    await invite(firm, { email: oldAddress, role: "member", resend: true });

    expect(await accept(person, invitationId)).toBe(200);
    expect((await membershipOf(firm, person.userId))?.role).toBe("member");
    expect(await removalsOf(firm)).toEqual([]);
  });

  test("their record goes with their account, and the administrator's name with theirs", async () => {
    const firm = await createFirm();
    const [first, second] = [
      await joinedMember(firm),
      await joinedMember(firm),
    ];
    await removeByAdministrator(firm, first);
    await removeByAdministrator(firm, second);

    await db.transaction(async (tx) => {
      await forgetAccountRemovals(testTransaction(tx), first.userId);
      await forgetAccountRemovals(testTransaction(tx), firm.owner.userId);
    });

    expect(await removalsOf(firm)).toEqual([
      { userId: second.userId, removedBy: null },
    ]);
  });
});

test("a member who leaves is not kept out", async () => {
  const firm = await createFirm();
  const person = await joinedMember(firm);
  const [browser] = await db
    .select({ id: session.id })
    .from(session)
    .where(eq(session.userId, person.userId));
  const left = await leaveOrganization({
    organizationId: firm.organizationId,
    userId: person.userId,
    sessionId: browser?.id ?? panic("The member has no session"),
  });
  expect(left.isOk()).toBe(true);
  expect(await membershipOf(firm, person.userId)).toBeUndefined();

  expect(await removalsOf(firm)).toEqual([]);
});

test("the audit log names who changed a role, from what and to what", async () => {
  const firm = await createFirm();
  const person = await signInHuman(`promoted-${unique()}@stella.dev`);
  const invitationId = await invite(firm, {
    email: person.email,
    role: "member",
  });
  const accepted = await post(person, "organization/accept-invitation", {
    invitationId,
  });
  expect(accepted.status).toBe(200);
  const membership =
    (await membershipOf(firm, person.userId)) ??
    panic("The invited person is not a member");

  const changed = await post(firm.owner, "organization/update-member-role", {
    organizationId: firm.organizationId,
    memberId: membership.id,
    role: "admin",
  });

  expect(changed.status).toBe(200);
  expect((await membershipOf(firm, person.userId))?.role).toBe("admin");
  expect((await memberEntriesOf(firm)).at(-1)).toEqual({
    userId: firm.owner.userId,
    metadata: expect.objectContaining({
      change: "member-role-changed",
      memberId: membership.id,
      userId: person.userId,
      previousRole: "member",
      role: "admin",
    }),
  });
});
