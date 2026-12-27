import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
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

import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";

import {
  chatMessages,
  chatThreads,
  chatThreadShares,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import {
  claimChatTurnForExecution,
  createChatTurnAcceptance,
  insertChatTurnAcceptanceOnTx,
  startChatTurnRun,
} from "@/api/handlers/chat/chat-turn-persistence";
import { chatRoute } from "@/api/handlers/chat/routes";
import { createHttpApp } from "@/api/http/app";
import { getAuth, realtimeAuthorizers } from "@/api/lib/auth";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { createChatRunLog } from "@/api/lib/chat/run-log";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { sweepBoundStreams } from "@/api/lib/sse";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Following a running answer in a chat thread someone shared, over the real
// chat routes and their member authentication, with a run log written the
// way a producing turn writes it. The reader rejoins the run and receives the
// answer as it forms, never the events only its owner acts on; their stream
// ends at the next access sweep once the share or a matter the thread draws
// on is gone, while the owner keeps the answer; and they cannot stop it.

// timeout: each test signs two people in through the real auth stack and
// holds two live join streams across access sweeps.
setDefaultTimeout(120_000);

let testDb: TestDatabase;

beforeAll(async () => {
  testDb = await initAgentAuthTestDb();
});

const server = serveForTest(
  createHttpApp({ routes: chatRoute, middleware: [errorBoundary] }),
);

afterAll(async () => {
  await server.stop();
  await releaseAgentAuthTestDb();
});

const BASE = "http://localhost";

/** The name of an event only the owner's session acts on. */
const OWNER_ONLY_EVENT = "approval-requested";

type Turn = {
  organizationId: SafeId<"organization">;
  owner: SafeId<"user">;
  runId: string;
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
  workspaceId: SafeId<"workspace">;
};

const turnRequest = async (
  turn: Turn,
  action: "join" | "resume" | "cancel",
  cookie: string,
): Promise<Response> =>
  await server.fetch(
    new Request(
      `${BASE}/chat/threads/${turn.threadId}/turns/${turn.turnId}/${action}${
        action === "cancel" ? "" : `?runId=${turn.runId}`
      }`,
      { headers: { cookie }, method: action === "cancel" ? "POST" : "GET" },
    ),
  );

const unwrap = <T, E>(result: Result<T, E>): T =>
  Result.isError(result)
    ? panic("Unexpected failure", result.error)
    : result.value;

const textChunk = (messageId: string, delta: string): StreamChunk => ({
  type: EventType.TEXT_MESSAGE_CONTENT,
  messageId,
  delta,
});

type Fixture = {
  owner: HumanBrowser;
  colleague: HumanBrowser;
  turn: Turn;
  log: ReturnType<typeof createChatRunLog>;
};

/** An owner and a colleague on one matter, and a running turn in an owner's
 *  chat drawing on that matter, with part of its answer, and an approval prompt, logged. */
const createRunningTurn = async (): Promise<Fixture> => {
  const auth = getAuth();
  const owner = await signInHuman(
    `chat-share-owner-${Bun.randomUUIDv7()}@stella.dev`,
  );
  const organization = await auth.api.createOrganization({
    body: {
      name: "Dvořáková Kalina advokáti",
      slug: `chat-share-${Bun.randomUUIDv7()}`,
    },
    headers: owner.headers(),
  });
  await owner.setActiveOrganization(organization.id);
  const colleague = await signInHuman(
    `chat-share-colleague-${Bun.randomUUIDv7()}@stella.dev`,
  );
  const invitation = await auth.api.createInvitation({
    body: {
      email: colleague.email,
      role: "member",
      organizationId: organization.id,
    },
    headers: owner.headers(),
  });
  await auth.api.acceptInvitation({
    body: { invitationId: invitation.id },
    headers: colleague.headers(),
  });
  await colleague.setActiveOrganization(organization.id);

  const organizationId = brandPersistedOrganizationId(organization.id);
  const ownerId = brandPersistedUserId(owner.userId);
  const workspaceId = createSafeId<"workspace">();
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Novák v. Stavby Brno",
    reference: `SP-${workspaceId}`,
  });
  await testDb.insert(workspaceMembers).values([
    { workspaceId, userId: ownerId },
    { workspaceId, userId: brandPersistedUserId(colleague.userId) },
  ]);
  const threadId = createSafeId<"chatThread">();
  const userMessageId = createSafeId<"chatMessage">();
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId,
    title: "Nájem: doba trvání",
    userId: ownerId,
    // A chat outside any matter that draws on one: the reader must reach
    // that matter to read it.
    workspaceId: null,
    dataWorkspaceIds: [workspaceId],
  });
  await testDb.insert(chatMessages).values({
    id: userMessageId,
    threadId,
    userId: ownerId,
    workspaceId: null,
    role: "user",
    content: toPersistedChatMessageContentV3({
      data: [{ content: "Do kdy trvá nájem?", type: "text" }],
    }),
  });
  const db = driverScopedDb(
    createScopedDb(testDb, [workspaceId], organizationId, ownerId),
  );
  const safeDb = toSafeDbMock(db);
  const acceptance = createChatTurnAcceptance({
    source: { type: "member" },
    organizationId,
    threadId,
    userId: ownerId,
    userMessageId,
    workspaceId: null,
  });
  unwrap(
    await withChatRunPings(
      async (pings) =>
        await safeDb(
          async (tx) =>
            await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
        ),
    ),
  );
  const execution =
    unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId,
        safeDb,
        threadId,
        userId: ownerId,
        workspaceId: null,
      }),
    ) ?? panic("Expected the turn to be claimed");
  const runId = Bun.randomUUIDv7();
  expect(unwrap(await startChatTurnRun({ execution, runId, safeDb }))).toBe(
    "owned",
  );
  const log = createChatRunLog({ db, execution, organizationId, runId });
  await log.append([
    { type: EventType.RUN_STARTED, threadId, runId },
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "answer",
      role: "assistant",
    },
    textChunk("answer", "Nájem trvá"),
    {
      type: EventType.CUSTOM,
      name: OWNER_ONLY_EVENT,
      value: {
        toolCallId: "call-1",
        approval: { id: engineApprovalId("call-1") },
      },
    },
  ]);
  return {
    owner,
    colleague,
    turn: {
      organizationId,
      owner: ownerId,
      runId,
      threadId,
      turnId: execution.id,
      workspaceId,
    },
    log,
  };
};

const shareWithColleague = async ({ colleague, turn }: Fixture) =>
  await testDb.insert(chatThreadShares).values({
    id: createSafeId<"chatThreadShare">(),
    threadId: turn.threadId,
    organizationId: turn.organizationId,
    targetKind: "member",
    userId: brandPersistedUserId(colleague.userId),
    role: "view",
    invitedByUserId: turn.owner,
  });

/** A join stream held open: read as far as a text, or to its end. */
const holdJoin = (response: Response) => {
  const reader = (
    response.body ?? panic("The join stream has no body")
  ).getReader();
  const decoder = new TextDecoder();
  let received = "";
  const readUntil = async (text: string): Promise<"ended" | "received"> => {
    while (!received.includes(text)) {
      const { done, value } = await reader.read();
      if (done) {
        return "ended";
      }
      received += decoder.decode(value, { stream: true });
    }
    return "received";
  };
  const release = async () => {
    // swallow-ok: a stream the test held open; cancelling only detaches it
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  };
  return { readUntil, received: () => received, release };
};

/** How a reader stops reaching the thread while they follow it. */
const endings = {
  "the share is removed": async ({ turn }: Fixture) => {
    await testDb
      .delete(chatThreadShares)
      .where(eq(chatThreadShares.threadId, turn.threadId));
  },
  "they lose the thread's matter": async ({ colleague, turn }: Fixture) => {
    await testDb
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, turn.workspaceId),
          eq(workspaceMembers.userId, brandPersistedUserId(colleague.userId)),
        ),
      );
  },
} satisfies Record<string, (fixture: Fixture) => Promise<void>>;

describe("following a running answer in a shared chat thread", () => {
  test("before it is shared, a colleague cannot probe, rejoin or stop the turn", async () => {
    const { colleague, turn } = await createRunningTurn();
    for (const action of ["resume", "join", "cancel"] as const) {
      const refused = await turnRequest(turn, action, colleague.cookieHeader());
      expect(refused.status).toBe(404);
      expect(await refused.text()).not.toContain("Nájem trvá");
    }
  });

  for (const [ending, endAccess] of Object.entries(endings)) {
    test(`a reader follows the answer without the owner's prompts, cannot stop it, and their stream ends when ${ending}`, async () => {
      const fixture = await createRunningTurn();
      const { colleague, owner, turn, log } = fixture;
      await shareWithColleague(fixture);

      // The owner, at the same moment, as the control: the turn runs.
      const ownerProbe = await turnRequest(
        turn,
        "resume",
        owner.cookieHeader(),
      );
      expect(ownerProbe.status).toBe(200);
      expect(await ownerProbe.json()).toMatchObject({ type: "running" });
      // The reader opens the thread over the same routes: its page names the
      // running turn, which is what the live view follows.
      const page = await server.fetch(
        new Request(`${BASE}/chat/threads/${turn.threadId}/messages`, {
          headers: { cookie: colleague.cookieHeader() },
        }),
      );
      expect(page.status).toBe(200);
      expect(await page.json()).toMatchObject({
        access: { type: "participant", role: "view", via: "member" },
        activeTurnId: turn.turnId,
      });
      const probe = await turnRequest(turn, "resume", colleague.cookieHeader());
      expect(probe.status).toBe(200);
      expect(await probe.json()).toEqual({
        type: "running",
        turnId: turn.turnId,
        runId: turn.runId,
      });
      const readerJoin = holdJoin(
        await turnRequest(turn, "join", colleague.cookieHeader()),
      );
      const ownerJoin = holdJoin(
        await turnRequest(turn, "join", owner.cookieHeader()),
      );
      try {
        // Both follow the same answer; only the owner gets its prompt. The
        // owner's stream proves the logged prompt reaches a stream at all.
        expect(await ownerJoin.readUntil(OWNER_ONLY_EVENT)).toBe("received");
        expect(await readerJoin.readUntil("Nájem trvá")).toBe("received");
        await log.append([textChunk("answer", " do roku 2031")]);
        expect(await readerJoin.readUntil(" do roku 2031")).toBe("received");
        expect(readerJoin.received()).not.toContain(OWNER_ONLY_EVENT);

        // Reading is not acting: the reader's stop is refused, the turn runs.
        const stop = await turnRequest(
          turn,
          "cancel",
          colleague.cookieHeader(),
        );
        expect(stop.status).toBe(404);
        const stillRunning = await turnRequest(
          turn,
          "resume",
          owner.cookieHeader(),
        );
        expect(await stillRunning.json()).toMatchObject({ type: "running" });

        // A sweep while access holds ends nothing.
        await sweepBoundStreams(realtimeAuthorizers.sessions);
        await log.append([textChunk("answer", ", pak se obnoví")]);
        expect(await readerJoin.readUntil(", pak se obnoví")).toBe("received");

        await endAccess(fixture);
        await sweepBoundStreams(realtimeAuthorizers.sessions);

        expect(await readerJoin.readUntil("konec")).toBe("ended");
        await log.append([textChunk("answer", " konec")]);
        expect(readerJoin.received()).not.toContain("konec");
        // The owner follows the answer on.
        expect(await ownerJoin.readUntil("konec")).toBe("received");
        // And the reader cannot rejoin it.
        const rejoin = await turnRequest(
          turn,
          "join",
          colleague.cookieHeader(),
        );
        expect([403, 404]).toContain(rejoin.status);
        expect(await rejoin.text()).not.toContain("konec");
      } finally {
        await readerJoin.release();
        await ownerJoin.release();
      }
    });
  }
});
