import "@/api/tests/setup-env";
import { assert, choice, host, test } from "@anomaly/tear/mbt";
import type { Choice } from "@anomaly/tear/mbt";
import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import {
  member,
  organization,
  organizationSsoPendingMember,
  ssoProvider,
  user,
} from "@/api/db/auth-schema";
import {
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import {
  admitMember,
  lockAdmission,
} from "@/api/lib/db/member-admission/admit-member";
import { admitFromDirectory } from "@/api/lib/db/member-admission/join-request";
import { updateOrganizationSsoRequirement } from "@/api/lib/db/sso-management";
import { encodeNewSsoOidcConfig } from "@/api/lib/db/sso-provider-config";
import {
  approveOrganizationSsoPendingMember,
  provisionSsoMemberByProviderRecord,
  rejectOrganizationSsoPendingMember,
} from "@/api/lib/db/sso-provisioning";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { getRlsFixture } from "@/api/tests/security/rls-fixture";

/**
 * One person and one organization: every way in, the two ways out, and what an
 * administrator changes in between. Requests are named by the order they were
 * left in, so an old one can be answered after it stopped counting.
 */

type Policy = "jit_active" | "admin_approval" | "invite_only";

type Action =
  | { type: "sign-in" }
  | { type: "directory-change" }
  | { type: "invite" }
  | { type: "accept" }
  | { type: "approve"; request: number }
  | { type: "decline"; request: number }
  | { type: "remove" }
  | { type: "leave" }
  | { type: "set-policy"; policy: Policy }
  | { type: "remove-provider" }
  | { type: "connect-provider" };

type Entry = { action: Action; outcome: string };

type Snapshot = {
  isMember: boolean;
  /** Every request seen, with how many removals had happened when it was left. */
  requests: { status: string; removalsBefore: number }[];
  /** The newest request that waits, by its place in `requests`. */
  waiting: number | null;
  hasProvider: boolean;
  policy: Policy;
  isInvited: boolean;
  log: Entry[];
};

const DELETED = "gone";

const IDP_ORIGIN = "https://idp.members.test";
const storedProvider = encodeNewSsoOidcConfig({
  pkce: true,
  authorizationEndpoint: `${IDP_ORIGIN}/authorize`,
  tokenEndpoint: `${IDP_ORIGIN}/token`,
  jwksEndpoint: `${IDP_ORIGIN}/jwks`,
});
const oidcConfig = storedProvider.isOk()
  ? storedProvider.value
  : panic(storedProvider.error.message);

// Each trial owns its organization. Keep the fixture for the host process so
// rebuilding the schema is paid once, including during shrinking.
let fixture: ReturnType<typeof getRlsFixture> | undefined;

const open = async () => {
  fixture ??= getRlsFixture();
  const { testDb } = await fixture;
  const organizationId = mintAuthProviderId<"organization">();
  const administrator = mintAuthProviderId<"user">();
  const userId = mintAuthProviderId<"user">();
  await testDb.insert(user).values(
    [administrator, userId].map((id) => ({
      id,
      name: "Jana Malá",
      email: `${id.toLowerCase()}@members.test`,
      emailVerified: true,
    })),
  );
  await testDb.insert(organization).values({
    id: organizationId,
    name: "Members",
    slug: organizationId,
    createdAt: new Date(0),
  });
  await testDb.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await testDb.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    userId: administrator,
    role: "owner",
    createdAt: new Date(0),
  });

  const membership = and(
    eq(member.organizationId, organizationId),
    eq(member.userId, userId),
  );
  const requestIds: string[] = [];
  const removalsBefore: number[] = [];
  const log: Entry[] = [];
  let providerRecordId: string | null = null;
  let policy: Policy = "jit_active";
  let invitedAt: Date | null = null;
  let removals = 0;

  const connectProvider = async () => {
    providerRecordId = Bun.randomUUIDv7();
    await testDb.insert(ssoProvider).values({
      id: providerRecordId,
      providerId: `sso_${providerRecordId}`,
      organizationId,
      issuer: IDP_ORIGIN,
      domain: "members.test",
      oidcConfig,
    });
  };
  const setPolicy = async (provisioningMode: Policy) => {
    const saved = await updateOrganizationSsoRequirement(testDb, {
      organizationId,
      requirement: "optional",
      provisioningMode,
      seatLimit: null,
      recordAuditEvent: auditRecorderDouble(),
    });
    if (saved.isErr()) {
      panic(saved.error.message);
    }
    policy = provisioningMode;
  };
  const answer = (request: number) => ({
    organizationId,
    pendingId: requestIds[request] ?? panic("No such request"),
    reviewedBy: administrator,
    recordAuditEvent: auditRecorderDouble(),
  });
  const endMembership = async (by: "administrator" | "themselves") =>
    await testDb.transaction(async (tx) => {
      const [row] = await tx
        .select({ id: member.id })
        .from(member)
        .where(membership);
      if (row === undefined) {
        return "no member";
      }
      await removeOrganizationMemberInTransaction(testTransaction(tx), {
        organizationId,
        memberId: row.id,
        userId,
        actor:
          by === "administrator"
            ? { type: "user", userId: administrator }
            : { type: "leaving-member", userId, sessionId: "no-session" },
      });
      return "removed";
    });

  const run = async (action: Action): Promise<string> => {
    switch (action.type) {
      case "sign-in":
        return (
          await provisionSsoMemberByProviderRecord(testDb, {
            ssoProviderRecordId:
              providerRecordId ?? panic("No provider to sign in through"),
            userId,
          })
        ).status;
      case "directory-change":
        return (
          await withAggregateTransaction(
            testDb,
            async (tx) =>
              await admitFromDirectory(tx, {
                admission: await lockAdmission(tx, {
                  organizationId,
                  userId,
                  heldBy: { type: "account" },
                }),
                connectionId: "directory",
                now: new Date(),
              }),
          )
        ).status;
      case "invite": {
        const [row] = await testDb
          .select({ now: sql<string>`clock_timestamp()` })
          .from(organization)
          .where(eq(organization.id, organizationId));
        invitedAt = new Date(row?.now ?? panic("The database told no time"));
        return "invited";
      }
      // An invitation to an address the removal did not know: it stays open,
      // and only when it was sent tells whether it counts.
      case "accept": {
        const sentAt = invitedAt ?? panic("Nobody was invited");
        const outcome = await withAggregateTransaction(
          testDb,
          async (tx) =>
            await admitMember(tx, {
              admission: await lockAdmission(tx, {
                organizationId,
                userId,
                heldBy: { type: "invited_account" },
              }),
              route: {
                type: "invitation",
                role: "member",
                invitedAt: sentAt,
                recordAuditEvent: auditRecorderDouble(),
              },
              now: new Date(),
            }),
        );
        if (outcome.status !== "refused") {
          invitedAt = null;
        }
        return outcome.status;
      }
      case "approve": {
        const approved = await approveOrganizationSsoPendingMember(
          testDb,
          answer(action.request),
        );
        return approved.isOk() ? "approved" : approved.error.reason;
      }
      case "decline": {
        const declined = await rejectOrganizationSsoPendingMember(
          testDb,
          answer(action.request),
        );
        return declined.isOk() ? "declined" : declined.error.reason;
      }
      case "remove": {
        const outcome = await endMembership("administrator");
        if (outcome === "removed") {
          removals += 1;
        }
        return outcome;
      }
      case "leave":
        return await endMembership("themselves");
      case "set-policy":
        await setPolicy(action.policy);
        return action.policy;
      case "remove-provider":
        await testDb
          .delete(ssoProvider)
          .where(eq(ssoProvider.organizationId, organizationId));
        providerRecordId = null;
        return "removed";
      case "connect-provider":
        await connectProvider();
        return "connected";
      default:
        action satisfies never;
        return panic("Unhandled action");
    }
  };

  const observe = async (): Promise<Snapshot> => {
    const stored = await testDb
      .select({
        id: organizationSsoPendingMember.id,
        status: organizationSsoPendingMember.status,
      })
      .from(organizationSsoPendingMember)
      .where(eq(organizationSsoPendingMember.organizationId, organizationId));
    for (const { id } of stored) {
      if (!requestIds.includes(id)) {
        requestIds.push(id);
        removalsBefore.push(removals);
      }
    }
    const requests = requestIds.map((id, index) => ({
      status: stored.find((row) => row.id === id)?.status ?? DELETED,
      removalsBefore: removalsBefore[index] ?? panic("Request without a time"),
    }));
    const waiting = requests.findLastIndex(
      ({ status }) => status === "pending",
    );
    return {
      isMember: (await testDb.$count(member, membership)) === 1,
      requests,
      waiting: waiting === -1 ? null : waiting,
      hasProvider: providerRecordId !== null,
      policy,
      isInvited: invitedAt !== null,
      log: [...log],
    };
  };

  await connectProvider();
  await setPolicy(policy);
  const app = { run, observe, log, last: await observe() };
  return app;
};

const members = host<
  Awaited<ReturnType<typeof open>>,
  Action,
  string,
  Snapshot
>({
  open,
  async act(app, action) {
    const outcome = await app.run(action);
    app.log.push({ action, outcome });
    app.last = await app.observe();
    return outcome;
  },
  observe: (app) => app.last,
});

/** Whether an administrator removed the person and none let them back in since. */
const isKeptOut = (log: readonly Entry[]) => {
  let keptOut = false;
  let invitedSince = false;
  for (const { action, outcome } of log) {
    if (action.type === "remove" && outcome === "removed") {
      keptOut = true;
      invitedSince = false;
    } else if (action.type === "invite") {
      invitedSince = true;
    } else if (action.type === "approve" && outcome === "approved") {
      keptOut = false;
    } else if (
      action.type === "accept" &&
      outcome === "admitted" &&
      invitedSince
    ) {
      keptOut = false;
    }
  }
  return keptOut;
};

const removalsIn = (log: readonly Entry[]) =>
  log.filter(
    ({ action, outcome }) => action.type === "remove" && outcome === "removed",
  ).length;

export default test<Action, Record<string, never>, { members: typeof members }>(
  {
    id: "member-admission",
    hosts: { members },
    maxSteps: 12,
    state: () => ({}),
    choices({ snapshots: { members: now } }) {
      const choices: Choice<Action>[] = [
        choice<Action>({ type: "directory-change" }, 2),
        choice<Action>({ type: "invite" }),
        choice<Action>({ type: "set-policy", policy: "jit_active" }),
        choice<Action>({ type: "set-policy", policy: "admin_approval" }),
        choice<Action>({ type: "set-policy", policy: "invite_only" }),
        now.hasProvider
          ? choice<Action>({ type: "remove-provider" })
          : choice<Action>({ type: "connect-provider" }, 3),
        ...now.requests.flatMap((_, request) => [
          choice<Action>({ type: "approve", request }, 2),
          choice<Action>({ type: "decline", request }),
        ]),
      ];
      if (now.hasProvider) {
        choices.push(choice<Action>({ type: "sign-in" }, 4));
      }
      if (now.isInvited) {
        choices.push(choice<Action>({ type: "accept" }, 3));
      }
      if (now.isMember) {
        choices.push(
          choice<Action>({ type: "remove" }, 5),
          choice<Action>({ type: "leave" }),
        );
      }
      return choices;
    },
    act(w, action) {
      w.hosts.members.send(action);
    },
    check({ snapshots: { members: now } }) {
      const keptOut = isKeptOut(now.log);
      assert(
        !(keptOut && now.isMember),
        "stays-out-until-an-administrator-acts",
        "a removed person is a member and no administrator let them back in",
      );

      const last = now.log.at(-1);
      if (last === undefined) {
        return;
      }
      const removals = removalsIn(now.log);
      if (last.action.type === "approve") {
        const request = now.requests[last.action.request];
        assert(
          request === undefined ||
            request.removalsBefore === removals ||
            last.outcome !== "approved",
          "a-request-from-before-a-removal-is-not-approved",
          "an administrator approved a request the removal had settled",
        );
      }
      if (
        last.action.type === "sign-in" &&
        keptOut &&
        now.policy !== "invite_only"
      ) {
        const request =
          now.waiting === null ? undefined : now.requests[now.waiting];
        assert(
          last.outcome === "pending" && request?.removalsBefore === removals,
          "a-removed-person-asks-again",
          "a removed person's sign-in left no new request",
        );
      }
      if (
        last.action.type === "sign-in" &&
        !keptOut &&
        now.policy === "jit_active"
      ) {
        assert(
          now.isMember,
          "nobody-else-is-kept-out",
          "a sign-in under automatic joining left out someone nobody removed",
        );
      }
      if (last.action.type === "accept" && last.outcome === "refused") {
        assert(
          keptOut,
          "an-invitation-counts-unless-it-is-older-than-a-removal",
          "an invitation was refused to someone nobody removed",
        );
      }
    },
  },
);
