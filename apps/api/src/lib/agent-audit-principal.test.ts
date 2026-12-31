import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { agentRegistration } from "@/api/db/agent-auth-schema";
import type { rootDb } from "@/api/db/root";
import {
  admitOAuthCredential,
  plannedRunCredential,
} from "@/api/lib/auth/oauth-grant-admission";
import { toSafeId } from "@/api/lib/branded-types";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { resolveAgentAuditExecution } from "./agent-audit-principal";

const organizationId = mintAuthProviderId<"organization">();
const userId = mintAuthProviderId<"user">();

let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

/** A client registered by an agent, claimed by the member unless changed. */
const registerAgent = async (
  changes: Partial<typeof agentRegistration.$inferInsert> = {},
) => {
  const id = Bun.randomUUIDv7();
  await database.insert(agentRegistration).values({
    id,
    clientId: `client-${id}`,
    registrationType: "anonymous",
    status: "claimed",
    claimTokenHash: id,
    clientSecretSink:
      asTestRaw<typeof agentRegistration.$inferInsert.clientSecretSink>(
        "stored-value",
      ),
    boundOrganizationId: organizationId,
    boundUserId: userId,
    expiresAt: new Date("2027-01-01T00:00:00.000Z"),
    ...changes,
  });
  return { id, clientId: `client-${id}` };
};

/** Whom the log names for a call the member's token makes as that client. */
const executionOf = async (clientId: string) =>
  resolveAgentAuditExecution({
    credential: Result.unwrap(
      await admitOAuthCredential({
        scopes: [],
        credential: {
          clientId,
          issuedAt: 1_700_000_000,
          type: "oauth_client",
        },
        organizationId,
        userId,
        db: asTestRaw<Pick<typeof rootDb, "select">>(database),
      }),
    ),
    userId,
  });

const memberThroughMcp = {
  performer: { id: userId, type: "user" as const },
  trigger: { source: "mcp" as const, type: "direct" as const },
};

test("an agent the member claimed acts under its own name, on the member's account", async () => {
  const agent = await registerAgent();

  expect(await executionOf(agent.clientId)).toEqual({
    performer: { id: agent.id, name: null, type: "agent" },
    trigger: {
      ownerUserId: userId,
      source: "mcp",
      sourceId: agent.id,
      type: "credential",
    },
  });
});

test.each<[string, () => Partial<typeof agentRegistration.$inferInsert>]>([
  ["is not claimed yet", () => ({ status: "pending" })],
  [
    "was claimed by someone else",
    () => ({ boundUserId: mintAuthProviderId<"user">() }),
  ],
  [
    "was claimed for another organization",
    () => ({ boundOrganizationId: mintAuthProviderId<"organization">() }),
  ],
  [
    "belongs to another client",
    () => ({ clientId: `other-${Bun.randomUUIDv7()}` }),
  ],
])(
  "the member is named when the agent's registration %s",
  async (_label, changes) => {
    const agent = await registerAgent(changes());

    expect(await executionOf(agent.clientId)).toEqual(memberThroughMcp);
  },
);

test("a token delegated by the member is the member, through MCP", () => {
  expect(
    resolveAgentAuditExecution({
      credential: { type: "delegated_user" },
      userId: toSafeId<"user">(userId),
    }),
  ).toEqual(memberThroughMcp);
});

test("an assistant's run keeps its run and the member it works for", () => {
  expect(
    resolveAgentAuditExecution({
      credential: plannedRunCredential("run-1"),
      userId,
    }),
  ).toEqual({
    performer: {
      id: "stella-assistant",
      name: "Stella AI",
      type: "agent",
    },
    runId: "run-1",
    trigger: {
      ownerUserId: userId,
      source: "mcp",
      sourceId: "run-1",
      type: "credential",
    },
  });
});
