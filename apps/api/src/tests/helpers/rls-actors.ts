import { and, eq, inArray } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { member } from "@/api/db/auth-schema";
import { auditLogs } from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
} from "@/api/db/scoped";
import { unwrapStatus } from "@/api/http/status";
import { createAuditRecorder } from "@/api/lib/audit-log";
import type { AuditResourceType } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { FeatureId } from "@/api/lib/feature-access/registry";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { grantedFeatureSnapshot } from "@/api/tests/helpers/feature-grants";
import {
  createTestHandlerContext,
  type TestHandlerContextOverrides,
} from "@/api/tests/helpers/handler-context";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { enrolTimeBilling } from "@/api/tests/helpers/time-billing-enrolment";
import type { getRlsFixture } from "@/api/tests/security/rls-fixture";

type Fixture = Pick<
  Awaited<ReturnType<typeof getRlsFixture>>,
  "ids" | "testDb"
>;

type Subject<Input> = { handler: (input: Input) => unknown };

type ActorRequest = {
  by: "owner" | "lawyer" | "intern" | "stranger";
  method: "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
  /** The mounted route, with its parameters unresolved. */
  route: string;
  /** The matter in the address, for a write below one. */
  matter?: SafeId<"workspace">;
  /** Invited features the person's organization was granted. */
  features?: readonly FeatureId[];
} & Omit<
  Partial<TestHandlerContextOverrides>,
  "audit" | "request" | "safeDb" | "scopedDb" | "session" | "user"
>;

type Refused<Input> = {
  input: Input;
  refusal: { code: number; response: unknown };
};

/** The answer to a person whose role or organization does not admit them. */
export const FORBIDDEN = {
  code: 403,
  response: { code: "forbidden", message: "Forbidden" },
} as const;

const answerOf = async (answer: unknown) => {
  if (answer instanceof Response) {
    return { code: answer.status, value: await answer.json() };
  }
  return unwrapStatus(answer);
};

/** What a reader shows, narrowed to the columns `schema` names. */
export const shownBy = async <
  Input,
  const TSchema extends v.GenericSchema<unknown, unknown>,
>(
  reader: Subject<Input>,
  schema: TSchema,
  input: Input,
) => {
  const { code, value } = await answerOf(await reader.handler(input));
  ok(code === undefined || code < 300, `the reader answered ${String(code)}`);
  return v.parse(schema, value);
};

/** The same request once more answers `value` and leaves what `read` returns. */
export const expectNoChange = async <Input>(
  subject: Subject<Input>,
  read: () => Promise<unknown>,
  { input, value }: { input: Input; value: unknown },
) => {
  const before = await read();
  const answer = await answerOf(await subject.handler(input));
  ok(
    answer.code === undefined || answer.code < 300,
    `the repeated request answered ${String(answer.code)}`,
  );
  deepStrictEqual(answer.value, value);
  deepStrictEqual(await read(), before, "a repeated request changed state");
};

/** Each request gets its own refusal and leaves what `read` returns alone. */
export const expectRefusals = async <Input>(
  subject: Subject<Input>,
  read: () => Promise<unknown>,
  refused: readonly Refused<Input>[],
) => {
  const before = await read();
  for (const { input, refusal } of refused) {
    deepStrictEqual(await answerOf(await subject.handler(input)), {
      code: refusal.code,
      value: refusal.response,
    });
    deepStrictEqual(await read(), before, "a refused request changed state");
  }
};

/**
 * People around the fixture's first matter: the owner of its organization, a
 * lawyer and an intern there, and the owner of another organization. Their
 * stored roles match the ones their requests carry.
 */
export const rlsActors = async ({ testDb, ids }: Fixture) => {
  const people = {
    owner: {
      role: "owner",
      organizationId: ids.orgA,
      userId: ids.userA1,
      matters: [ids.wsA1],
    },
    lawyer: {
      role: "member",
      organizationId: ids.orgA,
      userId: ids.userAdmin,
      matters: [ids.wsA1],
    },
    intern: {
      role: "intern",
      organizationId: ids.orgA,
      userId: ids.userA2,
      matters: [ids.wsA1],
    },
    stranger: {
      role: "owner",
      organizationId: ids.orgB,
      userId: ids.userB1,
      matters: [ids.wsB1],
    },
  } as const;
  for (const { role, organizationId, userId } of Object.values(people)) {
    await testDb
      .update(member)
      .set({ role })
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
        ),
      );
  }

  const request = <Input>(
    _subject: Subject<Input>,
    { by, method, route, matter, features, ...fields }: ActorRequest,
  ) => {
    const { role, organizationId, userId, matters } = people[by];
    const sent = new Request(`https://example.test${route}`, { method });
    const featureAccessSnapshot =
      features === undefined
        ? undefined
        : grantedFeatureSnapshot({ organizationId, userId }, features);
    // The matters a signed-in person reaches, resolved from their membership.
    const scope = {
      organizationId,
      userId,
      serverValidatedWorkspaceIds: matters,
      featureAccessSnapshot,
    };
    return createTestHandlerContext<Input>({
      memberRole: sessionMemberRole(role),
      getWorkspaceAccess: async (id) =>
        await Promise.resolve(
          matters.some((held) => held === id)
            ? { id, status: WORKSPACE_STATUS.active }
            : null,
        ),
      getActiveWorkspaceIds: async () => await Promise.resolve([...matters]),
      ...(matter === undefined ? {} : { workspaceId: matter }),
      ...(featureAccessSnapshot === undefined ? {} : { featureAccessSnapshot }),
      ...fields,
      route,
      request: sent,
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      safeDb: executeRowsSafeDb(createMembershipSafeDb(testDb, scope)),
      scopedDb: executeRowsScopedDb(createMembershipScopedDb(testDb, scope)),
      audit: createAuditRecorder({
        organizationId,
        workspaceId: matter ?? null,
        userId,
        request: sent,
        server: null,
      }),
    });
  };

  /** Every recorded event about records of these types, in any organization. */
  const eventsAbout = async (...types: AuditResourceType[]) =>
    new Set(
      await testDb
        .select({
          userId: auditLogs.userId,
          action: auditLogs.action,
          resourceType: auditLogs.resourceType,
          resourceId: auditLogs.resourceId,
        })
        .from(auditLogs)
        .where(inArray(auditLogs.resourceType, types)),
    );

  return { people, request, eventsAbout, ids, testDb };
};

/** The answer to a person without the feature, or without the matter that holds
 *  the document they named. */
export const NOT_FOUND = {
  code: 404,
  response: { message: "Not found" },
} as const;

/** The same people, each with time billing switched on. */
export const billingActors = async (fixture: Fixture) => {
  const actors = await rlsActors(fixture);
  const { people } = actors;
  await enrolTimeBilling(fixture.testDb, Object.values(people));
  const request = <Input>(subject: Subject<Input>, sent: ActorRequest) =>
    actors.request(subject, { features: ["time-billing"], ...sent });
  return { ...actors, request };
};
