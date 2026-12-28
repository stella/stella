import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { member as members } from "@/api/db/auth-schema";
import {
  chatThreads,
  desktopRunnerRuns,
  entities,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { admitMcpSession } from "@/api/lib/auth/oauth-grant-admission";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import { endRunsWithoutMatters } from "@/api/lib/desktop-runner/store";
import { mintAgentRunToken } from "@/api/mcp/agent-run-token";
import { McpTokenVerificationError } from "@/api/mcp/errors";
import { handleMcpHttpRequest } from "@/api/mcp/server";
import {
  seedChatRun,
  seedComputer,
} from "@/api/tests/helpers/chat-run-fixture";
import { createMatterWithMember } from "@/api/tests/helpers/matter-with-member";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// A run's token is good while the run is open. The tokens are real, and the
// calls go through the MCP server's own request handler.

// timeout: real sign-in, token signing and PGlite run in-process.
setDefaultTimeout(180_000);

let db: TestDatabase;
/** Every statement the server ran since a test last emptied it. */
const statements: string[] = [];

beforeAll(async () => {
  db = await initAgentAuthTestDb({
    logger: {
      logQuery: (query) => {
        statements.push(query);
      },
    },
  });
});
afterAll(async () => {
  await releaseAgentAuthTestDb();
});

/** A member's run going on their computer, with the token it was given. */
const startRun = async () => {
  const matter = await createMatterWithMember(db);
  const owner = {
    organizationId: toSafeId<"organization">(matter.organizationId),
    userId: toSafeId<"user">(matter.member.userId),
  };
  const desktopId = Bun.randomUUIDv7();
  await seedComputer(db, { desktopId, owner });
  const { runId, threadId } = await seedChatRun(db, {
    desktopId,
    matterId: matter.workspaceId,
    owner,
    tokenMatterIds: [matter.workspaceId],
  });
  const { token } = await mintAgentRunToken({
    kind: "desktop_chat",
    ...owner,
    runId,
    workspaceIds: [matter.workspaceId],
  });
  return { matterId: matter.workspaceId, owner, runId, threadId, token };
};
type Run = Awaited<ReturnType<typeof startRun>>;
type Caller = Pick<Run, "matterId" | "owner" | "token">;

const closeMatter = async ({ matterId, owner }: Run) => {
  await db
    .update(workspaces)
    .set({ visibility: "assigned_only" })
    .where(eq(workspaces.id, matterId));
  await db
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, matterId),
        eq(workspaceMembers.userId, owner.userId),
      ),
    );
};

const finish = async ({ runId }: Run) => {
  await db
    .update(desktopRunnerRuns)
    .set({ state: "finished", outcome: "completed" })
    .where(eq(desktopRunnerRuns.runId, runId));
};

/** Each way a run ends, as the server records it. */
const ENDS = {
  "its member told it to stop": async ({ owner, runId }) => {
    const { control } = getDesktopRunnerControl();
    (await control.interruptRun({ owner, runId })).unwrap();
  },
  "its turn ended": finish,
  "its chat was deleted": async ({ threadId }) => {
    await db.delete(chatThreads).where(eq(chatThreads.id, threadId));
  },
  "its member lost a matter it holds": async (run) => {
    await closeMatter(run);
    await db.transaction(
      async (tx) =>
        await endRunsWithoutMatters(testTransaction(tx), {
          owner: run.owner,
          now: new Date("2026-06-01T00:00:00.000Z"),
        }),
    );
  },
} as const satisfies Record<string, (run: Run) => Promise<void>>;

const CALLS = {
  read: (_matterId: SafeId<"workspace">) => ({
    name: "list_matters",
    arguments: {},
  }),
  "document write": (matterId: SafeId<"workspace">) => ({
    name: "save_document",
    arguments: { matter_id: matterId, kind: "document", name: "Lease notes" },
  }),
  "matter write": (_matterId: SafeId<"workspace">) => ({
    name: "save_matter",
    arguments: { name: "Riverside lease" },
  }),
} as const;
const CALL_KINDS = [
  "read",
  "document write",
  "matter write",
] as const satisfies readonly (keyof typeof CALLS)[];

const call = async (
  { matterId, token }: Pick<Run, "matterId" | "token">,
  kind: keyof typeof CALLS,
) => {
  const response = await handleMcpHttpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: CALLS[kind](matterId),
      }),
    }),
    { mode: "default" },
  );
  return { status: response.status, text: await response.text() };
};

/** What the calls could have written, by name. */
const written = async ({
  matterId,
  owner,
}: Pick<Run, "matterId" | "owner">) => ({
  documents: (
    await db
      .select({ name: entities.name })
      .from(entities)
      .where(eq(entities.workspaceId, matterId))
  ).map(({ name }) => name),
  newMatters: (
    await db
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.organizationId, owner.organizationId))
  ).flatMap(({ id, name }) => (id === matterId ? [] : [name])),
});

const NOTHING = { documents: [], newMatters: [] };
const EVERYTHING = {
  documents: ["Lease notes"],
  newMatters: ["Riverside lease"],
};

const answeredSchema = v.object({
  jsonrpc: v.literal("2.0"),
  result: v.looseObject({
    isError: v.optional(v.literal(false)),
    content: v.array(
      v.looseObject({ type: v.literal("text"), text: v.string() }),
    ),
  }),
});

/** Each call is answered with a tool's result, and did what it names. */
const expectServed = async (run: Caller) => {
  const before = await written(run);
  for (const kind of CALL_KINDS) {
    const { status, text } = await call(run, kind);
    expect({ kind, status }).toEqual({ kind, status: 200 });
    // A JSON-RPC error is also a 200, and has no result.
    const { result } = v.parse(answeredSchema, JSON.parse(text));
    if (kind === "read") {
      expect(JSON.stringify(result.content)).toContain(run.matterId);
    }
  }
  expect(await written(run)).toEqual({
    documents: [...before.documents, ...EVERYTHING.documents],
    newMatters: [...before.newMatters, ...EVERYTHING.newMatters],
  });
};

/** 403: a client told 401 would look for another token instead. */
const expectRunEnded = async (run: Pick<Run, "matterId" | "token">) => {
  for (const kind of CALL_KINDS) {
    const { status, text } = await call(run, kind);
    expect({ kind, status }).toEqual({ kind, status: 403 });
    expect(JSON.parse(text)).toMatchObject({
      error: { message: expect.stringContaining("This run has ended") },
    });
  }
};

test("a run's calls are served while the run is going, for one read of the run each", async () => {
  const run = await startRun();
  await expectServed(run);

  statements.length = 0;
  expect((await call(run, "read")).status).toBe(200);
  expect(
    statements.filter((query) => query.includes('from "desktop_runner_runs"')),
  ).toHaveLength(1);
});

for (const [end, act] of Object.entries(ENDS)) {
  test(`a run's calls are refused once ${end}`, async () => {
    const run = await startRun();
    const other = await startRun();
    await act(run);
    await expectRunEnded(run);
    expect(await written(run)).toEqual(NOTHING);
    // Only that run ended.
    await expectServed(other);
  });
}

test("a run's calls do not reach a matter closed to its member before the run ends", async () => {
  const run = await startRun();
  await closeMatter(run);
  expect((await call(run, "read")).text).not.toContain(run.matterId);
  await call(run, "document write");
  expect((await written(run)).documents).toEqual([]);
});

test("a run's calls are refused once its member left the organization", async () => {
  const run = await startRun();
  const { organizationId, userId } = run.owner;
  await db
    .delete(members)
    .where(
      and(
        eq(members.organizationId, organizationId),
        eq(members.userId, userId),
      ),
    );
  for (const kind of CALL_KINDS) {
    expect((await call(run, kind)).status).toBe(403);
  }
  expect(await written(run)).toEqual(NOTHING);
});

test("a token is good for its own member's run only", async () => {
  const run = await startRun();
  const { owner } = await startRun();
  const { token } = await mintAgentRunToken({
    kind: "desktop_chat",
    ...owner,
    runId: run.runId,
    workspaceIds: [],
  });
  await expectRunEnded({ matterId: run.matterId, token });
});

test("a run without a chat, and a sandbox run the server keeps no record of, are served", async () => {
  const run = await startRun();
  await db
    .update(desktopRunnerRuns)
    .set({ chatThreadId: null, chatTurnId: null })
    .where(eq(desktopRunnerRuns.runId, run.runId));
  await expectServed(run);

  const { token } = await mintAgentRunToken({
    kind: "sandbox",
    ...run.owner,
    runId: Bun.randomUUIDv7(),
    workspaceIds: [run.matterId],
  });
  await expectServed({ ...run, token });
});

test("a run that is stopping may hand back what it made, and one that ended may not", async () => {
  const run = await startRun();
  const { organizationId, userId } = run.owner;
  const admits = async (runTokenUse: "call" | "result") =>
    Result.isOk(
      await admitMcpSession(
        {
          credential: {
            type: "agent_run",
            runId: run.runId,
            place: "computer",
          },
          organizationId,
          scopes: [],
          userId,
          workspaceIds: [],
        },
        { runTokenUse },
      ),
    );
  expect([await admits("call"), await admits("result")]).toEqual([true, true]);
  await ENDS["its member told it to stop"](run);
  expect([await admits("call"), await admits("result")]).toEqual([false, true]);
  await finish(run);
  expect([await admits("call"), await admits("result")]).toEqual([
    false,
    false,
  ]);
});

test("a run that could not be read is not taken for a going one", async () => {
  const run = await startRun();
  const admitted = await admitMcpSession(
    {
      credential: { type: "agent_run", runId: run.runId, place: "computer" },
      organizationId: run.owner.organizationId,
      scopes: [],
      userId: run.owner.userId,
      workspaceIds: [],
    },
    { db: { select: () => panic("The database is away") } },
  );
  expect(Result.isError(admitted) && admitted.error).toBeInstanceOf(
    McpTokenVerificationError,
  );
});
