import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import {
  SCOUT_KEY,
  SIGNAL_KIND,
  SIGNAL_KIND_ORIGIN,
  SIGNAL_SEVERITY,
  SIGNAL_STATUS,
  SUGGESTION_KIND,
} from "@stll/api-contract/signals";

import { member } from "@/api/db/auth-schema";
import { agentSkills, entities, signalEvents, signals } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { createAcceptSignal } from "@/api/handlers/signals/acceptances/create";
import assignSignal from "@/api/handlers/signals/assignments/create";
import dismissSignal from "@/api/handlers/signals/dismissals/create";
import snoozeSignal from "@/api/handlers/signals/snoozes/create";
import { createResponseSet } from "@/api/http/context";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { MemberRole } from "@/api/lib/member-roles";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { insertTestSkill } from "@/api/tests/helpers/agent-skill-db";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const acceptSignal = createAcceptSignal({
  flushEntitySearchRepairs: async () =>
    await Promise.resolve({ failed: 0, repaired: 0 }),
  taskFeatures: () => ({ governedWorkflow: false, legalLists: false }),
});

let testDb: TestDatabase;
let ids: TestIds;
const signalIds: SafeId<"signal">[] = [];
const taskNames: string[] = [];
const skillIds: SafeId<"agentSkill">[] = [];

/** The role the member holds now; their request may still carry another. */
const holdRole = async (userId: SafeId<"user">, role: MemberRole) => {
  await testDb
    .update(member)
    .set({ role })
    .where(and(eq(member.organizationId, ids.orgA), eq(member.userId, userId)));
};

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

beforeEach(async () => {
  await holdRole(ids.userA1, "owner");
  await holdRole(ids.userA2, "member");
});

afterEach(async () => {
  if (signalIds.length > 0) {
    await testDb.delete(signals).where(inArray(signals.id, signalIds));
  }
  if (taskNames.length > 0) {
    await testDb.delete(entities).where(inArray(entities.name, taskNames));
  }
  if (skillIds.length > 0) {
    await testDb.delete(agentSkills).where(inArray(agentSkills.id, skillIds));
  }
  signalIds.length = 0;
  skillIds.length = 0;
  taskNames.length = 0;
});

afterAll(async () => {
  await holdRole(ids.userA1, "member");
  await releaseRlsFixture();
});

type SeedOptions = Partial<
  Pick<
    typeof signals.$inferInsert,
    "evidence" | "kind" | "origin" | "subject" | "suggestions" | "workspaceId"
  >
>;

/** A signal of the first matter that offers a task there, unless told otherwise. */
const seedSignal = async (overrides: SeedOptions = {}) => {
  const signalId = createSafeId<"signal">();
  const name = `Answer the client ${signalId}`;
  signalIds.push(signalId);
  taskNames.push(name);
  await testDb.insert(signals).values({
    id: signalId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    kind: SIGNAL_KIND.REQUEST_SUBMITTED,
    origin: SIGNAL_KIND_ORIGIN[SIGNAL_KIND.REQUEST_SUBMITTED],
    scoutKey: SCOUT_KEY.MANUAL_REQUEST,
    severity: SIGNAL_SEVERITY.NOTICE,
    title: name,
    summary: name,
    subject: {
      type: "entity",
      workspaceId: ids.wsA1,
      entityId: ids.entityA1,
    },
    evidence: {
      kind: SIGNAL_KIND.REQUEST_SUBMITTED,
      description: name,
      attachments: [],
    },
    suggestions: [
      {
        kind: SUGGESTION_KIND.CREATE_TASK,
        workspaceId: ids.wsA1,
        name,
        dueAt: null,
      },
    ],
    dedupeKey: `decision-replay:${signalId}`,
    ...overrides,
  });
  return { name, signalId };
};

type SendOptions = {
  signalId: SafeId<"signal">;
  key: string;
  body: Record<string, unknown>;
  workspaceIds?: SafeId<"workspace">[];
  userId?: SafeId<"user">;
};

const contextOf = (
  route: string,
  {
    signalId,
    key,
    body,
    workspaceIds = [ids.wsA1],
    userId = ids.userA1,
  }: SendOptions,
) => ({
  audit: async () => await Promise.resolve(),
  body,
  getActiveWorkspaceIds: async () => await Promise.resolve(workspaceIds),
  getWorkspaceAccess: async (id: SafeId<"workspace">) =>
    await Promise.resolve(
      workspaceIds.includes(id) ? { id, status: "active" as const } : null,
    ),
  memberRole: sessionMemberRole("owner"),
  params: { signalId },
  query: {},
  request: new Request(`https://example.test${route}`, {
    method: "POST",
    headers: { "Idempotency-Key": key },
  }),
  route,
  safeDb: createSafeDb(testDb, workspaceIds, ids.orgA, userId),
  scopedDb: createScopedDb(testDb, workspaceIds, ids.orgA, userId),
  session: { activeOrganizationId: ids.orgA },
  set: createResponseSet(),
  user: { id: userId },
});

/** The first answer is the signal itself, a stored one an HTTP response. */
const statusOf = async (answer: unknown) => {
  const body: unknown =
    answer instanceof Response ? await answer.json() : answer;
  return typeof body === "object" && body !== null && "status" in body
    ? body.status
    : panic("The API answered with no signal");
};

const DECISIONS = {
  accept: {
    status: SIGNAL_STATUS.ACCEPTED,
    body: () => ({ suggestionKind: SUGGESTION_KIND.CREATE_TASK }),
    send: async (options: SendOptions) =>
      await acceptSignal.handler(
        createTestHandlerContext<Parameters<typeof acceptSignal.handler>[0]>(
          contextOf("/v1/signals/:signalId/acceptances", options),
        ),
      ),
  },
  assign: {
    status: SIGNAL_STATUS.NEW,
    body: () => ({ assigneeUserId: ids.userA1 }),
    send: async (options: SendOptions) =>
      await assignSignal.handler(
        createTestHandlerContext<Parameters<typeof assignSignal.handler>[0]>(
          contextOf("/v1/signals/:signalId/assignments", options),
        ),
      ),
  },
  dismiss: {
    status: SIGNAL_STATUS.DISMISSED,
    body: () => ({ reason: null }),
    send: async (options: SendOptions) =>
      await dismissSignal.handler(
        createTestHandlerContext<Parameters<typeof dismissSignal.handler>[0]>(
          contextOf("/v1/signals/:signalId/dismissals", options),
        ),
      ),
  },
  snooze: {
    status: SIGNAL_STATUS.SNOOZED,
    body: () => ({ until: "2999-01-01T09:00:00.000Z" }),
    send: async (options: SendOptions) =>
      await snoozeSignal.handler(
        createTestHandlerContext<Parameters<typeof snoozeSignal.handler>[0]>(
          contextOf("/v1/signals/:signalId/snoozes", options),
        ),
      ),
  },
} as const;

const DECISION_NAMES = ["accept", "assign", "dismiss", "snooze"] as const;

test.each(DECISION_NAMES)(
  "a repeated request to %s a signal gets the stored answer and decides once",
  async (decision) => {
    const { signalId } = await seedSignal();
    const { body, send, status } = DECISIONS[decision];
    const options = { signalId, key: Bun.randomUUIDv7(), body: body() };

    expect(await statusOf(await send(options))).toBe(status);
    const repeated = await send(options);
    expect(repeated).toBeInstanceOf(Response);
    expect(await statusOf(repeated)).toBe(status);

    const events = await testDb
      .select({ id: signalEvents.id })
      .from(signalEvents)
      .where(eq(signalEvents.signalId, signalId));
    expect(events).toHaveLength(1);
  },
);

test("a repeated acceptance creates one task", async () => {
  const { name, signalId } = await seedSignal();
  const { body, send } = DECISIONS.accept;
  const options = { signalId, key: Bun.randomUUIDv7(), body: body() };
  await send(options);
  await send(options);
  const tasks = await testDb
    .select({ id: entities.id })
    .from(entities)
    .where(and(eq(entities.workspaceId, ids.wsA1), eq(entities.name, name)));
  expect(tasks).toHaveLength(1);
});

test("a repeated request without access to the matter gets no stored answer", async () => {
  const { signalId } = await seedSignal();
  const { body, send } = DECISIONS.dismiss;
  const options = { signalId, key: Bun.randomUUIDv7(), body: body() };
  await send(options);
  expect(await send({ ...options, workspaceIds: [] })).toMatchObject({
    code: 404,
  });
});

test.each(DECISION_NAMES)(
  "a repeated request to %s a signal is refused once the member's role is lowered",
  async (decision) => {
    const { signalId } = await seedSignal();
    const { body, send } = DECISIONS[decision];
    const options = { signalId, key: Bun.randomUUIDv7(), body: body() };
    await send(options);
    await holdRole(ids.userA1, "intern");
    expect(await send(options)).toMatchObject({ code: 403 });
  },
);

test("a repeated decision on a law change follows the role the member holds now", async () => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA2,
    scope: "team",
  });
  skillIds.push(skillId);
  const { signalId } = await seedSignal({
    workspaceId: null,
    kind: SIGNAL_KIND.LAW_CHANGE,
    origin: SIGNAL_KIND_ORIGIN[SIGNAL_KIND.LAW_CHANGE],
    subject: { type: "none" },
    evidence: {
      kind: SIGNAL_KIND.LAW_CHANGE,
      proposalId: null,
      skillId,
      skillName: "Lease review",
      provision: "Section 1",
      versionKey: "2026-01-01",
      passageCount: 1,
      previously: "Thirty days",
      now: "Sixty days",
      inForce: null,
      transitional: null,
    },
    suggestions: [],
  });
  const { body, send, status } = DECISIONS.dismiss;
  const options = { signalId, key: Bun.randomUUIDv7(), body: body() };
  expect(await statusOf(await send(options))).toBe(status);
  // A member resolves signals, but only a manager sees those of a team skill.
  await holdRole(ids.userA1, "member");
  expect(await send(options)).toMatchObject({ code: 404 });
});

const TARGET_MATTER_CASES = [
  {
    target: "creates the task in",
    seed: (): SeedOptions => ({
      suggestions: [
        {
          kind: SUGGESTION_KIND.CREATE_TASK,
          workspaceId: ids.wsA2,
          name: "Answer the client",
          dueAt: null,
        },
      ],
    }),
    body: () => ({ suggestionKind: SUGGESTION_KIND.CREATE_TASK }),
  },
  {
    target: "reports as created",
    seed: (): SeedOptions => ({
      suggestions: [{ kind: SUGGESTION_KIND.PROMOTE_TO_WORKSPACE }],
    }),
    body: () => ({
      suggestionKind: SUGGESTION_KIND.PROMOTE_TO_WORKSPACE,
      result: { type: "workspace", workspaceId: ids.wsA2 },
    }),
  },
] as const;

test.each(TARGET_MATTER_CASES)(
  "a repeated acceptance needs the matter it $target",
  async ({ seed, body }) => {
    taskNames.push("Answer the client");
    const { signalId } = await seedSignal(seed());
    const { send, status } = DECISIONS.accept;
    const options = { signalId, key: Bun.randomUUIDv7(), body: body() };
    const both = [ids.wsA1, ids.wsA2];
    expect(await statusOf(await send({ ...options, workspaceIds: both }))).toBe(
      status,
    );
    const refused = {
      code: 404,
      response: { message: "Matter not found" },
    };
    expect(await send(options)).toMatchObject(refused);
    // A key never used gets the same answer, so it says nothing about the key.
    expect(await send({ ...options, key: Bun.randomUUIDv7() })).toMatchObject(
      refused,
    );
  },
);

test("a key answers only the person who sent it", async () => {
  const { signalId } = await seedSignal();
  const { body, send } = DECISIONS.dismiss;
  const options = { signalId, key: Bun.randomUUIDv7(), body: body() };
  await send(options);
  expect(await send({ ...options, userId: ids.userA2 })).toMatchObject({
    code: 409,
  });
});

test("a key answers only the signal it was sent for", async () => {
  const first = await seedSignal();
  const second = await seedSignal();
  const { body, send } = DECISIONS.dismiss;
  const key = Bun.randomUUIDv7();
  await send({ signalId: first.signalId, key, body: body() });
  expect(
    await send({ signalId: second.signalId, key, body: body() }),
  ).toMatchObject({ code: 422 });
  const [untouched] = await testDb
    .select({ status: signals.status })
    .from(signals)
    .where(eq(signals.id, second.signalId));
  expect(untouched).toEqual({ status: SIGNAL_STATUS.NEW });
});
