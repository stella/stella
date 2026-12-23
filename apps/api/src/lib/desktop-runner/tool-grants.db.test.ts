import { EventType } from "@tanstack/ai";
import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import fc from "fast-check";
import * as v from "valibot";

import { harnessSessionId } from "@stll/agent-engine";
import type { HarnessEvent, HarnessToolCall } from "@stll/agent-engine";
import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  chatLocalRunRequestSchema,
} from "@stll/api-contract/chat-local-run-request";
import { DESKTOP_RUNNER_PROTOCOL } from "@stll/api-contract/desktop-runner";
import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";
import { assertProperty } from "@stll/property-testing";
import { createTestClock } from "@stll/test-kit";

import {
  chatThreads,
  desktopRunnerCommands,
  desktopRunnerEvents,
  desktopRunnerRuns,
  desktopRunners,
  desktopRunnerToolGrants,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import { createDesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { createLocalDoorbell } from "@/api/lib/desktop-runner/doorbell";
import type { DesktopRunnerDb, RunOwner } from "@/api/lib/desktop-runner/store";
import { admitRunCall } from "@/api/lib/desktop-runner/tool-grants";
import type { ShownCall } from "@/api/lib/desktop-runner/tool-grants";
import {
  adoptedSource,
  createComputer,
  harnessChunks,
  isAsk,
  localSource,
} from "@/api/tests/helpers/fake-local-computer";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const TOOL = "save_task";
const ARGS = { title: "Call the court", note: null };
const SHOWN: ShownCall = { toolName: TOOL, shownArguments: ARGS };

const ids = createTestIds();
const clock = createTestClock();
const owner: RunOwner = { userId: ids.userA1, organizationId: ids.orgA };
const otherMember: RunOwner = { userId: ids.userA2, organizationId: ids.orgA };
let db: TestDatabase;
let control: ReturnType<typeof createDesktopRunnerControl>;

// timeout: seeding the shared RLS fixtures runs many inserts on a cold database
beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
  control = createDesktopRunnerControl({
    // SAFETY: the test database exposes the same Drizzle query and transaction
    // APIs as the owner connection the runner runs on.
    db: asTestRaw<DesktopRunnerDb>(db),
    doorbell: createLocalDoorbell(),
  });
}, 30_000);
afterAll(releaseTestDb);

type SeedRunOptions = {
  approvals?: DesktopRunnerApprovalMode;
  chat?: "thread" | "none";
};

const seedRun = async ({
  approvals = "ask",
  chat = "thread",
}: SeedRunOptions = {}) => {
  const desktopId = Bun.randomUUIDv7();
  const deviceJkt = `jkt-${desktopId}`;
  const now = new Date(clock.now());
  await db.insert(desktopRunners).values({
    ...owner,
    desktopId,
    deviceJkt,
    keyId: `key-${desktopId}`,
    sessionId: Bun.randomUUIDv7(),
    instanceId: "api-test",
    connection: "connected",
    protocol: DESKTOP_RUNNER_PROTOCOL.current,
    appVersion: "1.4.0",
    sidecarVersion: "1.4.0",
    harnesses: [],
    connectedAt: now,
    lastSeenAt: now,
  });
  const chatThreadId = createSafeId<"chatThread">();
  if (chat === "thread") {
    await db
      .insert(chatThreads)
      .values({ ...owner, id: chatThreadId, title: "A run on this computer" });
  }
  const runId = Bun.randomUUIDv7();
  await db.insert(desktopRunnerRuns).values({
    ...owner,
    runId,
    desktopId,
    deviceJkt,
    harness: "claude-code",
    harnessVersion: "2.1.309",
    workspaceIds: [],
    state: "running",
    leaseExpiresAt: new Date(now.getTime() + 60_000),
    chatThreadId: chat === "thread" ? chatThreadId : null,
  });
  await db.insert(desktopRunnerCommands).values({
    runId,
    kind: "run.start",
    commandKey: runId,
    payload: { policy: { approvals } },
  });
  return runId;
};

let eventSeq = 0;

/** Show the member a card for `call` and have the computer name the request. */
const ask = async (
  runId: string,
  call: ShownCall | null = SHOWN,
  requestId: string = Bun.randomUUIDv7(),
) => {
  if (call !== null) {
    (await control.recordAskedCall({ runId, requestId, call })).unwrap();
  }
  eventSeq += 1;
  await db.insert(desktopRunnerEvents).values({
    runId,
    seq: eventSeq,
    type: "run.approval_request",
    requestId,
    message: { type: "run.approval_request", runId, seq: eventSeq, requestId },
  });
  return requestId;
};

const answer = async (
  runId: string,
  requestId: string,
  decision: "approve" | "approve_for_session" | "deny" = "approve",
) =>
  (await control.answerApproval({ owner, runId, requestId, decision })).unwrap()
    .type;

const call = async (
  runId: string,
  {
    args = ARGS,
    toolName = TOOL,
    member = owner,
  }: {
    args?: Record<string, unknown>;
    toolName?: string;
    member?: RunOwner;
  } = {},
) =>
  (
    await control.admitRunCall({ owner: member, runId, toolName, args })
  ).unwrap().type;

const approvedRun = async () => {
  const runId = await seedRun();
  expect(await answer(runId, await ask(runId))).toBe("queued");
  return runId;
};

/** Admit a call, with `write` landing between its read of a grant and its use. */
const admitWithWriteBetween = async (
  runId: string,
  write: () => Promise<unknown>,
) => {
  let written: Promise<unknown> | undefined;
  // SAFETY: the test database exposes the same Drizzle query APIs as the
  // owner connection the runner runs on.
  const runnerDb = asTestRaw<DesktopRunnerDb>(db);
  const admission = await admitRunCall(
    {
      select: runnerDb.select.bind(runnerDb),
      update: (table) => {
        // Queued on the one connection ahead of the update itself.
        written ??= write();
        return runnerDb.update(table);
      },
    },
    { owner, runId, toolName: TOOL, args: ARGS },
  );
  expect(written).toBeDefined();
  await written;
  return admission;
};

const useGrant = async (requestId: string) =>
  await db
    .update(desktopRunnerToolGrants)
    .set({ usedAt: new Date(clock.now()) })
    .where(eq(desktopRunnerToolGrants.requestId, requestId));

describe("the member's approval of a stella call", () => {
  test("lets exactly that call run once", async () => {
    const runId = await approvedRun();
    expect(await call(runId, { args: { ...ARGS, title: "Other" } })).toBe(
      "not_approved",
    );
    expect(await call(runId, { toolName: "delete_task" })).toBe("not_approved");
    expect(await call(await seedRun())).toBe("not_approved");
    expect(await call(runId, { member: otherMember })).toBe("run_unavailable");

    expect(await call(runId, { args: { note: null, title: ARGS.title } })).toBe(
      "approved",
    );
    expect(await call(runId)).toBe("not_approved");
  });

  test("is one grant for one card, however often it is answered", async () => {
    const runId = await seedRun();
    const requestId = await ask(runId);
    const answers = await Promise.all([
      answer(runId, requestId),
      answer(runId, requestId),
    ]);
    expect(answers.toSorted()).toEqual(["duplicate", "queued"]);
    expect(await call(runId)).toBe("approved");
    // An answer sent again after the call gives nothing back.
    expect(await answer(runId, requestId)).toBe("duplicate");
    expect(await call(runId)).toBe("not_approved");
  });

  test("counts each card on its own", async () => {
    const runId = await seedRun();
    await answer(runId, await ask(runId));
    await answer(runId, await ask(runId));
    expect(await call(runId)).toBe("approved");
    expect(await call(runId)).toBe("approved");
    expect(await call(runId)).toBe("not_approved");
  });

  test.each(["deny", "approve_for_session"] as const)(
    "is not given by the answer %s",
    async (decision) => {
      const runId = await seedRun();
      expect(await answer(runId, await ask(runId), decision)).toBe("queued");
      expect(await call(runId)).toBe("not_approved");
    },
  );

  test("needs a card that showed the call, and an answer to it", async () => {
    const runId = await seedRun();
    await ask(runId);
    expect(await call(runId)).toBe("not_approved");
    expect(await answer(runId, await ask(runId, null))).toBe("queued");
    expect(await call(runId)).toBe("not_approved");
  });

  test("does not stand for a request that asked two things", async () => {
    const runId = await seedRun();
    const requestId = await ask(runId);
    const other = { ...ARGS, title: "Other" };
    (
      await control.recordAskedCall({
        runId,
        requestId,
        call: { toolName: TOOL, shownArguments: other },
      })
    ).unwrap();
    await answer(runId, requestId);
    expect(await call(runId)).toBe("not_approved");
    expect(await call(runId, { args: other })).toBe("not_approved");
  });

  test("ends when the run is told to stop, before its computer reports it", async () => {
    const runId = await approvedRun();
    expect((await control.interruptRun({ owner, runId })).unwrap()).toEqual({
      type: "queued",
    });
    expect(await call(runId)).toBe("run_unavailable");
    const [run] = await db
      .select({ state: desktopRunnerRuns.state })
      .from(desktopRunnerRuns)
      .where(eq(desktopRunnerRuns.runId, runId));
    expect(run?.state).toBe("running");
  });

  test("is not used up by a call the run is told to stop during", async () => {
    const runId = await approvedRun();
    const admission = await admitWithWriteBetween(
      runId,
      async () =>
        await db.insert(desktopRunnerCommands).values({
          runId,
          kind: "run.interrupt",
          commandKey: Bun.randomUUIDv7(),
          payload: {},
        }),
    );
    expect(admission).toEqual({ type: "run_unavailable" });
    const [grant] = await db
      .select({ usedAt: desktopRunnerToolGrants.usedAt })
      .from(desktopRunnerToolGrants)
      .where(eq(desktopRunnerToolGrants.runId, runId));
    expect(grant?.usedAt).toBeNull();
  });

  test("is gone for a call when another used the last one first", async () => {
    const runId = await seedRun();
    const only = await ask(runId);
    await answer(runId, only);
    expect(
      await admitWithWriteBetween(runId, async () => await useGrant(only)),
    ).toEqual({ type: "not_approved" });
  });

  test("leaves the next one to a call when another used the first", async () => {
    const runId = await seedRun();
    const requestIds = [await ask(runId), await ask(runId)];
    for (const requestId of requestIds) {
      await answer(runId, requestId);
    }
    const [first, second] = await db
      .select({ requestId: desktopRunnerToolGrants.requestId })
      .from(desktopRunnerToolGrants)
      .where(eq(desktopRunnerToolGrants.runId, runId))
      .orderBy(
        desktopRunnerToolGrants.approvedAt,
        desktopRunnerToolGrants.requestId,
      );
    const admission = await admitWithWriteBetween(
      runId,
      async () => await useGrant(first?.requestId ?? panic("Expected a grant")),
    );
    expect(admission).toMatchObject({
      type: "approved",
      requestId: second?.requestId ?? panic("Expected a second grant"),
    });
    expect(await call(runId)).toBe("not_approved");
  });

  test("ends with the run", async () => {
    const runId = await approvedRun();
    await db
      .update(desktopRunnerRuns)
      .set({ state: "finished", outcome: "completed" })
      .where(eq(desktopRunnerRuns.runId, runId));
    expect(await call(runId)).toBe("run_unavailable");
    await db
      .delete(desktopRunnerRuns)
      .where(eq(desktopRunnerRuns.runId, runId));
    expect(
      await db
        .select()
        .from(desktopRunnerToolGrants)
        .where(eq(desktopRunnerToolGrants.runId, runId)),
    ).toEqual([]);
  });

  test("is not asked for at Full auto, in a chat's run only", async () => {
    expect(await call(await seedRun({ approvals: "full_auto" }))).toBe(
      "unasked",
    );
    expect(
      await call(await seedRun({ approvals: "full_auto", chat: "none" })),
    ).toBe("run_unavailable");
  });

  test("is asked for when the run's start does not say its level", async () => {
    const runId = await seedRun({ approvals: "full_auto" });
    await db
      .update(desktopRunnerCommands)
      .set({ payload: {} })
      .where(
        and(
          eq(desktopRunnerCommands.runId, runId),
          eq(desktopRunnerCommands.kind, "run.start"),
        ),
      );
    expect(await call(runId)).toBe("not_approved");
  });
});

type AskOptions = { kind?: "mcp_tool" | "command"; opened?: boolean };

/**
 * A computer whose harness asks about `toolCall`, offering every answer, and
 * the position its question has among the run's events.
 */
const askingComputer = async (
  toolCall: { name: string; input: unknown },
  { kind = "mcp_tool", opened = true }: AskOptions = {},
) => {
  const asked: HarnessToolCall = {
    id: "call-1",
    ...toolCall,
    ...(toolCall.name.startsWith("mcp__other__") ? {} : { servedBy: "stella" }),
  };
  const events: HarnessEvent[] = [
    {
      type: "session.started",
      sessionId: harnessSessionId("session-grant"),
      continuation: { type: "fresh" },
    },
    { type: "tool.started", toolCall: asked },
    {
      type: "approval.requested",
      request: {
        requestId: Bun.randomUUIDv7(),
        kind,
        toolCall: asked,
        paths: [],
        fields: [],
        grants: [],
        lasting: null,
        toolNamedBy: "harness",
        reason: null,
        options: [
          { id: "accept", decision: "approve" },
          { id: "acceptForSession", decision: "approve_for_session" },
          { id: "decline", decision: "deny" },
        ],
      },
    },
    { type: "turn.completed", usage: null, boundary: null },
  ];
  const computer = createComputer();
  const chunks = (await harnessChunks(events)).filter(
    ({ type }) => opened || type !== EventType.TOOL_CALL_START,
  );
  computer.events(chunks);
  computer.finish();
  return { computer, askedAt: chunks.findIndex(isAsk) + 1 };
};

const readTurn = async (source: AsyncIterable<PublicStreamChunk>) => {
  const chunks: PublicStreamChunk[] = [];
  for await (const chunk of source) {
    chunks.push(chunk);
  }
  return chunks;
};

/** What the turn records when a harness asks about `toolCall`. */
const askedCalls = async (
  toolCall: { name: string; input: unknown },
  options?: AskOptions,
) => {
  const { computer } = await askingComputer(toolCall, options);
  await readTurn(localSource(computer)(new AbortController().signal));
  return computer.askedCalls.map((recorded) => recorded.call);
};

/** The answers a run takes to its question about `toolCall`, as cards read them. */
const answersOffered = async (name: string) => {
  const { computer } = await askingComputer({ name, input: ARGS });
  const chunks = await readTurn(
    localSource(computer)(new AbortController().signal),
  );
  return chunks.flatMap((chunk) => {
    const requests =
      chunk.type === EventType.TEXT_MESSAGE_START
        ? v.safeParse(
            v.array(chatLocalRunRequestSchema),
            chunk.metadata?.[CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY],
          )
        : null;
    return requests?.success
      ? requests.output.flatMap(({ ask: asked, status }) =>
          status === "pending" &&
          asked.kind === "approval" &&
          "decisions" in asked
            ? [asked.decisions]
            : [],
        )
      : [];
  });
};

const reordered = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(reordered);
  }
  return typeof value === "object" && value !== null
    ? Object.fromEntries(
        Object.entries(value)
          .toReversed()
          .map(([key, child]: [string, unknown]) => [key, reordered(child)]),
      )
    : value;
};

describe("the call a card shows", () => {
  test("is recorded for a tool of the run's own stella server only", async () => {
    expect(await askedCalls({ name: TOOL, input: ARGS })).toEqual([SHOWN]);
    expect(
      await askedCalls({ name: `mcp__stella__${TOOL}`, input: ARGS }),
    ).toEqual([SHOWN]);
    expect(
      await askedCalls({ name: `mcp__other__${TOOL}`, input: ARGS }),
    ).toEqual([]);
    expect(
      await askedCalls({ name: TOOL, input: ARGS }, { kind: "command" }),
    ).toEqual([]);
    // A card for a call the run never opened names no tool.
    expect(
      await askedCalls({ name: TOOL, input: ARGS }, { opened: false }),
    ).toEqual([]);
  });

  test("is recorded by the task that adopts the turn, so its approval holds", async () => {
    const runId = await seedRun();
    const requestId = Bun.randomUUIDv7();
    const { askedAt, computer } = await askingComputer({
      name: "mcp__stella__remember",
      input: { content: "Prefers short memos." },
    });
    // The first task read past the question and could not record it.
    expect(askedAt).toBeGreaterThan(0);
    computer.releaseAt(askedAt);
    computer.context.control = {
      ...computer.context.control,
      recordAskedCall: async (asked) =>
        await control.recordAskedCall({ ...asked, runId, requestId }),
    };
    await readTurn(adoptedSource(computer)(new AbortController().signal));

    await answer(runId, await ask(runId, null, requestId));
    const remembered = {
      args: { content: "Prefers short memos." },
      toolName: "remember",
    };
    expect(await call(runId, remembered)).toBe("approved");
    expect(await call(runId, remembered)).toBe("not_approved");
  });

  test("is answered for that one call, whatever the harness would take", async () => {
    for (const name of ["remember", "mcp__stella__remember"]) {
      expect(await answersOffered(name)).toEqual([["approve", "deny"]]);
    }
    expect(await answersOffered("mcp__other__remember")).toEqual([
      ["approve", "approve_for_session", "deny"],
    ]);
  });

  // timeout: every generated call goes through the turn reader and the database
  test("desktop-runner.tool-grant-matches-shown-input", async () => {
    const runId = await seedRun();
    const text = fc.oneof(
      fc.string({ unit: "binary" }),
      fc.string({
        unit: fc.constantFrom(
          "a",
          "\\",
          "u{202e}",
          "\u202E",
          "\u200D",
          "é",
          "\n",
        ),
      }),
    );
    const json = fc.letrec((tie) => ({
      value: fc.oneof(
        { maxDepth: 3 },
        text,
        fc.integer(),
        fc.boolean(),
        fc.constant(null),
        fc.constant("/workspace/notes.md"),
        fc.array(tie("value"), { maxLength: 3 }),
        fc.dictionary(text, tie("value"), { maxKeys: 3 }),
      ),
    })).value;
    await assertProperty(
      "desktop-runner.tool-grant-matches-shown-input",
      fc.asyncProperty(
        fc.dictionary(text, json, { minKeys: 1, maxKeys: 4 }),
        // The second is a desktop app that does not know the tool yet.
        fc.constantFrom(
          { name: TOOL, toolName: TOOL },
          { name: "mcp__stella__remember", toolName: "remember" },
        ),
        async (input, { name, toolName }) => {
          const [shown] = await askedCalls({ name, input });
          await answer(
            runId,
            await ask(runId, shown ?? panic("The card shows no stella call")),
          );
          const [first] = Object.keys(input);
          const changed = { ...input, [first ?? ""]: ["changed", input] };
          expect(await call(runId, { args: changed, toolName })).toBe(
            "not_approved",
          );
          const received = reordered(input);
          expect(
            await call(runId, {
              toolName,
              // SAFETY: the reordered copy of a generated record is a record
              args: asTestRaw<Record<string, unknown>>(received),
            }),
          ).toBe("approved");
        },
      ),
      { numRuns: 40 },
    );
  }, 60_000);
});
