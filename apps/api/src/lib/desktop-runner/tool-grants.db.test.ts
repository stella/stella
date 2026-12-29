import { EventType } from "@tanstack/ai";
import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as fc from "fast-check";
import * as v from "valibot";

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
import { createDesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { createLocalDoorbell } from "@/api/lib/desktop-runner/doorbell";
import { maskRunMessage } from "@/api/lib/desktop-runner/run-output-mask";
import type { DesktopRunnerDb, RunOwner } from "@/api/lib/desktop-runner/store";
import { admitRunCall } from "@/api/lib/desktop-runner/tool-grants";
import type { ShownCall } from "@/api/lib/desktop-runner/tool-grants";
import { CREDENTIALS } from "@/api/tests/helpers/credential-fixtures";
import {
  adoptedSource,
  askingChunks,
  askingComputer,
  createComputer,
  localSource,
  readTurn,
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
  askedHash: string | null = null,
) => {
  if (call !== null) {
    (
      await control.recordAskedCall({
        organizationId: owner.organizationId,
        runId,
        requestId,
        call,
        askedHash,
      })
    ).unwrap();
  }
  eventSeq += 1;
  await db.insert(desktopRunnerEvents).values({
    runId,
    seq: eventSeq,
    type: "run.approval_request",
    requestId,
    message: maskRunMessage({
      type: "run.approval_request",
      runId,
      seq: eventSeq,
      requestId,
      kind: "mcp_tool",
      summary: "Allow the call?",
    }),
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

  test("holds for a call whose card shows a credential masked", async () => {
    const runId = await seedRun();
    const args = { ...ARGS, note: `Renew ${CREDENTIALS.gitlab} by Friday` };
    const other = { ...ARGS, note: `Renew ${CREDENTIALS.github} by Friday` };
    const { call: shown, askedHash } = await askedCall({
      name: TOOL,
      input: args,
    });
    expect(shown.shownArguments).toEqual({
      ...ARGS,
      note: "Renew [redacted-secret] by Friday",
    });
    await answer(runId, await ask(runId, shown, undefined, askedHash));
    expect(await call(runId, { args: { ...args, title: "Other" } })).toBe(
      "not_approved",
    );
    expect(await call(runId, { args: other })).toBe("not_approved");
    expect(await call(runId, { args })).toBe("approved");
  });

  test("is asked for again when a masked call was stored without its hash", async () => {
    const runId = await seedRun();
    const args = { ...ARGS, note: `Renew ${CREDENTIALS.gitlab} by Friday` };
    const { call: shown } = await askedCall({ name: TOOL, input: args });
    await answer(runId, await ask(runId, shown));
    expect(await call(runId, { args })).toBe("not_approved");
  });

  test("counts each card on its own", async () => {
    const runId = await seedRun();
    await answer(runId, await ask(runId));
    await answer(runId, await ask(runId));
    expect(await call(runId)).toBe("approved");
    expect(await call(runId)).toBe("approved");
    expect(await call(runId)).toBe("not_approved");
  });

  test("holds for its own run when another run's request has the same id", async () => {
    const requestId = Bun.randomUUIDv7();
    const runs = [await seedRun(), await seedRun()];
    for (const runId of runs) {
      await answer(runId, await ask(runId, SHOWN, requestId));
    }
    for (const runId of runs) {
      expect(await call(runId)).toBe("approved");
      expect(await call(runId)).toBe("not_approved");
    }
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
        organizationId: owner.organizationId,
        runId,
        requestId,
        call: { toolName: TOOL, shownArguments: other },
        askedHash: null,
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
    // SAFETY: the test database exposes the same Drizzle query APIs as the
    // owner connection the runner runs on.
    const runnerDb = asTestRaw<DesktopRunnerDb>(db);
    const stopThenClaim: DesktopRunnerDb["transaction"] = async (
      ...transaction
    ) => {
      await db.insert(desktopRunnerCommands).values({
        runId,
        kind: "run.interrupt",
        commandKey: Bun.randomUUIDv7(),
        payload: {},
      });
      return await runnerDb.transaction(...transaction);
    };
    const admission = await admitRunCall(
      { select: runnerDb.select.bind(runnerDb), transaction: stopThenClaim },
      { owner, runId, toolName: TOOL, args: ARGS },
    );
    expect(admission).toEqual({ type: "run_unavailable" });
    const [grant] = await db
      .select({ usedAt: desktopRunnerToolGrants.usedAt })
      .from(desktopRunnerToolGrants)
      .where(eq(desktopRunnerToolGrants.runId, runId));
    expect(grant?.usedAt).toBeNull();
  });

  test("is used up in the order the member gave it", async () => {
    const runId = await seedRun();
    const requestIds = [await ask(runId), await ask(runId)];
    // Answered in the other order than asked.
    for (const requestId of requestIds.toReversed()) {
      await answer(runId, requestId);
    }
    const given = await db
      .select({ requestId: desktopRunnerToolGrants.requestId })
      .from(desktopRunnerToolGrants)
      .where(eq(desktopRunnerToolGrants.runId, runId))
      .orderBy(
        desktopRunnerToolGrants.approvedAt,
        desktopRunnerToolGrants.requestId,
      );
    expect(given).toHaveLength(2);
    for (const { requestId } of given) {
      const admission = await control.admitRunCall({
        owner,
        runId,
        toolName: TOOL,
        args: ARGS,
      });
      expect(admission.unwrap()).toMatchObject({ type: "approved", requestId });
    }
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

/** What the turn records when a harness asks about `toolCall`. */
const recordedCalls = async (
  toolCall: { name: string; input: unknown },
  options?: Parameters<typeof askingComputer>[1],
) => {
  const { computer } = await askingComputer(toolCall, { owner, ...options });
  await readTurn(localSource(computer)(new AbortController().signal));
  return computer.askedCalls;
};

const askedCalls = async (...asked: Parameters<typeof recordedCalls>) =>
  (await recordedCalls(...asked)).map((recorded) => recorded.call);

/** The one stella call the turn records for `toolCall`. */
const askedCall = async (...asked: Parameters<typeof recordedCalls>) =>
  (await recordedCalls(...asked)).at(0) ??
  panic("The card shows no stella call");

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
    const { askedAt, computer } = await askingComputer(
      {
        name: "mcp__stella__remember",
        input: { content: "Prefers short memos." },
      },
      { owner },
    );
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

  test("is the one the card shows when a message names its request twice", async () => {
    const runId = await seedRun();
    const requestId = Bun.randomUUIDv7();
    const other = { ...ARGS, title: "Other" };
    const chunks = await askingChunks(
      { name: TOOL, input: ARGS },
      { requestId },
    );
    const computer = createComputer();
    computer.context.owner = owner;
    await computer.gatewayEvents(
      chunks.map((chunk) => {
        if (
          chunk.type !== EventType.RUN_FINISHED ||
          chunk.outcome?.type !== "interrupt"
        ) {
          return chunk;
        }
        // The first names no call of the run, so no card can show it.
        const unshown = chunk.outcome.interrupts.map(
          ({ toolCallId: _toolCallId, ...interrupt }) => ({
            ...interrupt,
            metadata: { ...interrupt.metadata, input: other },
          }),
        );
        return {
          ...chunk,
          outcome: {
            ...chunk.outcome,
            interrupts: [...unshown, ...chunk.outcome.interrupts],
          },
        };
      }),
    );
    computer.finish();
    await readTurn(localSource(computer)(new AbortController().signal));
    const [recorded, ...rest] = computer.askedCalls;
    expect(rest).toEqual([]);
    expect(recorded?.call).toEqual(SHOWN);
    await answer(
      runId,
      await ask(runId, recorded?.call, requestId, recorded?.askedHash),
    );
    expect(await call(runId, { args: other })).toBe("not_approved");
    expect(await call(runId)).toBe("approved");
    expect(await call(runId, { args: other })).toBe("not_approved");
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
          const { call: shown, askedHash } = await askedCall({ name, input });
          await answer(runId, await ask(runId, shown, undefined, askedHash));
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

  // timeout: every generated call goes through the turn reader and the database
  test("desktop-runner.tool-grant-tells-masked-text-apart", async () => {
    const runId = await seedRun();
    const plain = fc.constantFrom("", "Renew ", "\u202E", " by Friday\n", "é ");
    const credentials = fc
      .shuffledSubarray(Object.values(CREDENTIALS), {
        minLength: 2,
        maxLength: 2,
      })
      .map(([asked = "", other = ""]) => ({ asked, other }));
    // Where the credential stands: beside text, in a list, in an object.
    const place = fc.constantFrom(
      (text: string): unknown => text,
      (text: string): unknown => ["first", text],
      (text: string): unknown => ({ inner: { text }, count: 2 }),
    );
    await assertProperty(
      "desktop-runner.tool-grant-tells-masked-text-apart",
      fc.asyncProperty(
        credentials,
        plain,
        plain,
        place,
        async ({ asked, other }, before, after, at) => {
          const withText = (credential: string) => ({
            ...ARGS,
            detail: at(`${before} ${credential} ${after}`),
          });
          const { call: shown, askedHash } = await askedCall({
            name: TOOL,
            input: withText(asked),
          });
          expect(JSON.stringify(shown)).not.toContain(
            JSON.stringify(asked).slice(1, -1),
          );
          await answer(runId, await ask(runId, shown, undefined, askedHash));
          for (const credential of [other, "[redacted-secret]"]) {
            expect(await call(runId, { args: withText(credential) })).toBe(
              "not_approved",
            );
          }
          expect(
            await call(runId, {
              // SAFETY: the reordered copy of a record is a record
              args: asTestRaw<Record<string, unknown>>(
                reordered(withText(asked)),
              ),
            }),
          ).toBe("approved");
        },
      ),
      { numRuns: 40 },
    );
  }, 60_000);
});
