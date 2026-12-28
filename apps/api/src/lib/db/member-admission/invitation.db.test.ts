import { panic } from "better-result";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";

import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import {
  invitation,
  member,
  organizationSsoPendingMember,
} from "@/api/db/auth-schema";
import { agentSkills, auditLogs } from "@/api/db/schema";
import { env } from "@/api/env";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import type { SafeId } from "@/api/lib/branded-types";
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
