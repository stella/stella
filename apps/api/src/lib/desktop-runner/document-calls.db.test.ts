import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, TransactionRollbackError } from "drizzle-orm";
import fc from "fast-check";

import {
  CHAT_LOCAL_RUN_DOCUMENT_CALL_CLAIM_MS,
  CHAT_LOCAL_RUN_DOCUMENT_CALL_LEFT_BEHIND_MS,
  type ChatLocalRunDocument,
} from "@stll/api-contract/chat-local-run-document-call";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestClock } from "@stll/test-kit";

import { member } from "@/api/db/auth-schema";
import {
  desktopRunnerCommands,
  desktopRunnerDocumentCalls,
  desktopRunnerRuns,
} from "@/api/db/schema";
import { deleteDesktopRunners } from "@/api/lib/account-deletion-steps";
import { toSafeId } from "@/api/lib/branded-types";
import { contentLookupKey } from "@/api/lib/content-encryption";
import { exactArgumentsText } from "@/api/lib/desktop-runner/app-calls";
import {
  answerDocumentCall,
  claimDocumentCall,
  closeLeftBehindDocumentCall,
  closeUnclaimedDocumentCall,
  declineDocumentCall,
  listOpenDocumentCalls,
  openDocumentCall,
  readDocumentCall,
  readPlacedSuggestions,
} from "@/api/lib/desktop-runner/document-calls";
import type { DesktopRunnerDb, RunOwner } from "@/api/lib/desktop-runner/store";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import { sanitizeOutputCredentials } from "@/api/lib/observability/credential-text";
import { internalFailureResult } from "@/api/mcp/tool-utils";
import {
  seedChatRun,
  seedComputer,
} from "@/api/tests/helpers/chat-run-fixture";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const TOOL = "suggest_changes";
const CLAUSE = "The tenant pays the rent by the fifth day of each month.";
const ARGS = { operations: [{ type: "deleteBlock", text: CLAUSE }] };
const RESULT = { ok: true, status: "queued", note: CLAUSE };

const ids = createTestIds();
const clock = createTestClock();
const owner: RunOwner = { userId: ids.userA1, organizationId: ids.orgA };
const colleague: RunOwner = { userId: ids.userA2, organizationId: ids.orgA };
/** The same member, acting in another organization. */
const elsewhereOwner: RunOwner = {
  userId: ids.userA1,
  organizationId: ids.orgB,
};
const desktopId = Bun.randomUUIDv7();
let testDb: TestDatabase;
let db: DesktopRunnerDb;

const now = () => new Date(clock.now());

// timeout: seeding the shared RLS fixtures runs many inserts on a cold database
beforeAll(async () => {
  testDb = await getTestDb();
  await setupRlsTestData(testDb, ids);
  await seedComputer(testDb, { desktopId, owner });
  // SAFETY: the test database exposes the same Drizzle query and transaction
  // APIs as the owner connection the runner runs on.
  db = asTestRaw<DesktopRunnerDb>(testDb);
}, 30_000);
afterAll(releaseTestDb);

const newDocument = (): ChatLocalRunDocument => ({
  workspaceId: ids.wsA1,
  entityId: Bun.randomUUIDv7(),
  fileFieldId: Bun.randomUUIDv7(),
});

const seedRun = async (
  document: ChatLocalRunDocument | null = newDocument(),
) => {
  const run = await seedChatRun(testDb, {
    desktopId,
    owner,
    tokenMatterIds: [ids.wsA1],
  });
  await testDb
    .update(desktopRunnerRuns)
    .set({ openDocument: document })
    .where(eq(desktopRunnerRuns.runId, run.runId));
  return { ...run, document };
};

const open = async (
  runId: string,
  decidedCallId: string | null = null,
  at = now(),
) =>
  await openDocumentCall(db, {
    owner,
    runId,
    toolName: TOOL,
    args: ARGS,
    decidedCallId,
    now: at,
  });

const openedId = async (runId: string) => {
  const opened = await open(runId);
  return opened.type === "opened"
    ? opened.callId
    : panic(`Expected a new call, got ${opened.type}`);
};

const seedCall = async () => {
  const run = await seedRun();
  const callId = await openedId(run.runId);
  const document = run.document ?? panic("The run has a document");
  const page = {
    owner,
    threadId: run.threadId,
    callId,
    claimId: Bun.randomUUIDv7(),
  };
  return { ...run, callId, document, page };
};

/** A run of `runOwner`, on a computer of its own, that asked for `ARGS`. */
const seedAskedRun = async (runOwner: RunOwner) => {
  const computer = Bun.randomUUIDv7();
  await seedComputer(testDb, { desktopId: computer, owner: runOwner });
  const { runId } = await seedChatRun(testDb, {
    desktopId: computer,
    owner: runOwner,
    tokenMatterIds: [],
  });
  await testDb
    .update(desktopRunnerRuns)
    .set({ openDocument: newDocument() })
    .where(eq(desktopRunnerRuns.runId, runId));
  const opened = await openDocumentCall(db, {
    owner: runOwner,
    runId,
    toolName: TOOL,
    args: ARGS,
    decidedCallId: null,
    now: now(),
  });
  expect(opened.type).toBe("opened");
  return runId;
};

describe("a run's change to its open document", () => {
  test("one page takes the call and its answer reaches the run", async () => {
    const { runId, callId, document, page } = await seedCall();
    expect(await listOpenDocumentCalls(db, { runId, now: now() })).toEqual([
      callId,
    ]);
    expect(
      await claimDocumentCall(db, { ...page, document, now: now() }),
    ).toEqual({
      type: "claimed",
      runId,
      toolName: TOOL,
      args: ARGS,
    });
    // The same page asks again after a lost reply; a second tab gets nothing.
    expect(
      (await claimDocumentCall(db, { ...page, document, now: now() })).type,
    ).toBe("claimed");
    const otherTab = { ...page, claimId: Bun.randomUUIDv7() };
    expect(
      await claimDocumentCall(db, { ...otherTab, document, now: now() }),
    ).toEqual({
      type: "unavailable",
    });
    const answer = { result: RESULT, suggestionIds: [], now: now() };
    expect(await answerDocumentCall(db, { ...otherTab, ...answer })).toEqual({
      type: "not_found",
    });
    expect(await answerDocumentCall(db, { ...page, ...answer })).toEqual({
      type: "answered",
      runId,
    });
    expect(await readDocumentCall(db, { owner, runId, callId })).toEqual({
      type: "answered",
      claimedAt: expect.any(Date),
      result: RESULT,
      suggestionIds: [],
    });
  });

  test("a call is refused to every other member, chat and document", async () => {
    const { runId, callId, document, page } = await seedCall();
    const elsewhere = await seedRun();
    const claim = { ...page, document, now: now() };
    expect(await claimDocumentCall(db, { ...claim, owner: colleague })).toEqual(
      {
        type: "not_found",
      },
    );
    expect(
      await claimDocumentCall(db, { ...claim, threadId: elsewhere.threadId }),
    ).toEqual({
      type: "not_found",
    });
    for (const changed of ["workspaceId", "entityId", "fileFieldId"] as const) {
      expect(
        await claimDocumentCall(db, {
          ...claim,
          document: { ...document, [changed]: Bun.randomUUIDv7() },
        }),
      ).toEqual({ type: "other_document" });
    }
    expect(
      await readDocumentCall(db, { owner: colleague, runId, callId }),
    ).toBeNull();
    expect(await readDocumentCall(db, { owner, runId, callId })).toEqual({
      type: "open",
    });
  });

  test("neither a colleague nor the member's other organization takes, declines or answers a call", async () => {
    const { runId, callId, document, page } = await seedCall();
    const strangers = [colleague, elsewhereOwner];
    for (const stranger of strangers) {
      const claim = { ...page, owner: stranger, document, now: now() };
      expect(await claimDocumentCall(db, claim)).toEqual({ type: "not_found" });
      expect(
        await declineDocumentCall(db, {
          ...page,
          owner: stranger,
          reason: "other_version",
        }),
      ).toBe(false);
    }
    expect(await readDocumentCall(db, { owner, runId, callId })).toEqual({
      type: "open",
    });

    const taken = await claimDocumentCall(db, {
      ...page,
      document,
      now: now(),
    });
    expect(taken.type).toBe("claimed");
    for (const stranger of strangers) {
      expect(
        await answerDocumentCall(db, {
          ...page,
          owner: stranger,
          result: { ok: true },
          suggestionIds: [],
          now: now(),
        }),
      ).toEqual({ type: "not_found" });
    }
    expect(await readDocumentCall(db, { owner, runId, callId })).toMatchObject({
      type: "claimed",
    });
  });

  test("a run without a document, or told to stop, opens nothing", async () => {
    const without = await seedRun(null);
    expect(await open(without.runId)).toEqual({ type: "no_document" });
    const { runId, document, page } = await seedCall();
    await testDb.insert(desktopRunnerCommands).values({
      runId,
      kind: "run.interrupt",
      commandKey: Bun.randomUUIDv7(),
      payload: {},
    });
    expect(
      await claimDocumentCall(db, { ...page, document, now: now() }),
    ).toEqual({
      type: "unavailable",
    });
    expect(await open(runId)).toEqual({ type: "no_document" });
  });

  test("no page can claim a call whose time is over", async () => {
    const { runId, callId, document, page } = await seedCall();
    await declineDocumentCall(db, { ...page, reason: "other_version" });
    const late = new Date(
      clock.now() + CHAT_LOCAL_RUN_DOCUMENT_CALL_CLAIM_MS + 1,
    );
    expect(await listOpenDocumentCalls(db, { runId, now: late })).toEqual([]);
    expect(
      await claimDocumentCall(db, { ...page, document, now: late }),
    ).toEqual({
      type: "unavailable",
    });
    await closeUnclaimedDocumentCall(db, { callId, now: late });
    expect(await readDocumentCall(db, { owner, runId, callId })).toEqual({
      type: "closed",
      declineReason: "other_version",
    });
  });

  test("a claimed call takes its answer after the run ended", async () => {
    const { runId, callId, document, page } = await seedCall();
    await claimDocumentCall(db, { ...page, document, now: now() });
    await closeUnclaimedDocumentCall(db, { callId, now: now() });
    await testDb
      .update(desktopRunnerRuns)
      .set({ state: "lost" })
      .where(eq(desktopRunnerRuns.runId, runId));
    await answerDocumentCall(db, {
      ...page,
      result: RESULT,
      suggestionIds: [],
      now: now(),
    });
    expect((await readDocumentCall(db, { owner, runId, callId }))?.type).toBe(
      "answered",
    );
  });

  test("a change is asked for anew only once its suggestions are decided", async () => {
    const { runId, callId, document, page } = await seedCall();
    await claimDocumentCall(db, { ...page, document, now: now() });
    await answerDocumentCall(db, {
      ...page,
      result: RESULT,
      suggestionIds: [Bun.randomUUIDv7()],
      now: now(),
    });
    expect(await open(runId)).toEqual({ type: "answered", callId });
    const again = await open(runId, callId);
    expect(again.type).toBe("opened");
    // The decided call opens one new call, not one per repeat.
    expect((await open(runId, callId)).type).toBe("joined");
  });

  test("a call its page left behind ends only after every try of that page, and is then asked for anew", async () => {
    const { runId, callId, document, page } = await seedCall();
    await claimDocumentCall(db, { ...page, document, now: now() });
    const early = new Date(
      clock.now() + CHAT_LOCAL_RUN_DOCUMENT_CALL_LEFT_BEHIND_MS - 1000,
    );
    expect(await open(runId, null, early)).toEqual({ type: "joined", callId });
    await closeLeftBehindDocumentCall(db, { callId, now: early });
    expect((await readDocumentCall(db, { owner, runId, callId }))?.type).toBe(
      "claimed",
    );

    const late = new Date(
      clock.now() + CHAT_LOCAL_RUN_DOCUMENT_CALL_LEFT_BEHIND_MS + 1000,
    );
    expect(await open(runId, null, late)).toMatchObject({
      type: "left_behind",
      callId,
    });
    await closeLeftBehindDocumentCall(db, { callId, now: late });
    expect((await open(runId, null, late)).type).toBe("opened");
    // The page that comes back after all is told that its call is over.
    expect(
      await answerDocumentCall(db, {
        ...page,
        result: RESULT,
        suggestionIds: [],
        now: late,
      }),
    ).toEqual({ type: "not_found" });
  });

  test("names what the run's calls placed in its chat, to its member only", async () => {
    const { runId, threadId, document, page } = await seedCall();
    const suggestionIds = [Bun.randomUUIDv7()];
    await claimDocumentCall(db, { ...page, document, now: now() });
    await answerDocumentCall(db, {
      ...page,
      result: RESULT,
      suggestionIds,
      now: now(),
    });
    expect(await readPlacedSuggestions(db, { owner, runId })).toEqual({
      threadId: toSafeId<"chatThread">(threadId),
      suggestionIds,
    });
    expect(
      await readPlacedSuggestions(db, { owner: colleague, runId }),
    ).toEqual({ threadId: null, suggestionIds: [] });
  });

  test("two changes that differ only in a masked text are two calls", async () => {
    const { runId } = await seedRun();
    const ask = async (text: string) =>
      await openDocumentCall(db, {
        owner,
        runId,
        toolName: TOOL,
        args: { operations: [{ type: "deleteBlock", text }] },
        decidedCallId: null,
        now: now(),
      });
    const tokens = ["a", "b"].map((digit) => `ghp_${digit.repeat(36)}`);
    expect(new Set(tokens.map(sanitizeOutputCredentials)).size).toBe(1);
    const opened: string[] = [];
    for (const token of tokens) {
      opened.push((await ask(token)).type);
    }
    expect(opened).toEqual(["opened", "opened"]);
  });

  test("the stored hash is the organization's own, not one anybody can compute", async () => {
    const storedHash = async (runOwner: RunOwner) => {
      const runId = await seedAskedRun(runOwner);
      const row = (
        await testDb
          .select({ hash: desktopRunnerDocumentCalls.argumentsHash })
          .from(desktopRunnerDocumentCalls)
          .where(eq(desktopRunnerDocumentCalls.runId, runId))
      ).at(0);
      return row?.hash ?? panic("The call is stored");
    };
    const hash = await storedHash(owner);
    expect(await storedHash(owner)).toBe(hash);
    const elsewhere = await storedHash(elsewhereOwner);
    expect(elsewhere).not.toBe(hash);
    const text = exactArgumentsText(ARGS);
    for (const { organizationId } of [owner, elsewhereOwner]) {
      const computable = [text, `${organizationId}\u0000${text}`].map(
        sha256Hex,
      );
      expect(computable).not.toContain(hash);
      expect(computable).not.toContain(elsewhere);
    }
  });

  test("a change that cannot be stored is reported without its text or hash", async () => {
    const { runId } = await seedRun();
    const args = { operations: [{ type: "deleteBlock", text: CLAUSE }] };
    const hash = await contentLookupKey(
      owner.organizationId,
      exactArgumentsText(args),
    );
    // Longer than its column, so the insert itself is refused.
    const failure = await openDocumentCall(db, {
      owner,
      runId,
      toolName: "t".repeat(200),
      args,
      decidedCallId: null,
      now: now(),
    }).then(
      () => panic("The call was stored"),
      (error: unknown) => error,
    );
    // The driver's error names what it was given, so there is what to leak.
    expect(Bun.inspect(failure)).toContain(hash);
    const analytics = installRecordingAnalytics();
    const logs = installRecordingLogger();
    try {
      const answer = internalFailureResult(
        new DatabaseError({ message: "The store failed", cause: failure }),
        "mcp.suggest_changes.request_error",
      );
      expect(logs.records.length + analytics.events.length).toBeGreaterThan(0);
      const said = JSON.stringify([answer, logs.records, analytics.events]);
      expect(said).not.toContain(hash);
      expect(said).not.toContain(CLAUSE);
    } finally {
      logs.restore();
      analytics.restore();
    }
  });

  test("stored rows hold no text of the document", async () => {
    const { runId, document, page } = await seedCall();
    await claimDocumentCall(db, { ...page, document, now: now() });
    await answerDocumentCall(db, {
      ...page,
      result: RESULT,
      suggestionIds: [],
      now: now(),
    });
    const [row] = await testDb
      .select()
      .from(desktopRunnerDocumentCalls)
      .where(eq(desktopRunnerDocumentCalls.runId, runId));
    const { argumentsEncrypted, resultEncrypted, ...plain } =
      row ?? panic("The call is stored");
    expect(JSON.stringify(plain)).not.toContain(CLAUSE);
    expect(argumentsEncrypted.length).toBeGreaterThan(0);
    expect(resultEncrypted?.length).toBeGreaterThan(0);
  });

  test("one change sent any number of times reaches one page once", async () => {
    const step = fc.oneof(
      fc.constant("send" as const),
      fc.constant("answer" as const),
      fc.record({ claimBy: fc.integer({ min: 0, max: 2 }) }),
    );
    await assertProperty(
      "one change sent any number of times reaches one page once",
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 12 }),
        async (steps) => {
          const { runId, document, page } = await seedCall();
          const tabs = [0, 1, 2].map(() => Bun.randomUUIDv7());
          const executedBy = new Set<string>();
          for (const action of steps) {
            if (action === "send") {
              await open(runId);
              continue;
            }
            if (action === "answer") {
              for (const claimId of executedBy) {
                await answerDocumentCall(db, {
                  ...page,
                  claimId,
                  result: RESULT,
                  suggestionIds: [Bun.randomUUIDv7()],
                  now: now(),
                });
              }
              continue;
            }
            const claimId =
              tabs[action.claimBy] ?? panic("Every action names a tab");
            const rows = await testDb
              .select({ id: desktopRunnerDocumentCalls.id })
              .from(desktopRunnerDocumentCalls)
              .where(eq(desktopRunnerDocumentCalls.runId, runId));
            for (const { id } of rows) {
              const claimed = await claimDocumentCall(db, {
                ...page,
                callId: id,
                claimId,
                document,
                now: now(),
              });
              if (claimed.type === "claimed") {
                executedBy.add(claimId);
              }
            }
          }
          expect(executedBy.size).toBeLessThanOrEqual(1);
          const stored = await testDb
            .select({ id: desktopRunnerDocumentCalls.id })
            .from(desktopRunnerDocumentCalls)
            .where(eq(desktopRunnerDocumentCalls.runId, runId));
          expect(stored).toHaveLength(1);
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("a departing member's runs", () => {
  type Transaction = ReturnType<typeof testTransaction>;

  /** Whose runs, and the changes they asked for, are left after `remove`. */
  const leftAfter = async (remove: (tx: Transaction) => Promise<unknown>) => {
    const owners = { colleague, elsewhere: elsewhereOwner, owner };
    const seeded = await Promise.all(
      Object.entries(owners).map(async ([name, runOwner]) => ({
        name,
        runId: await seedAskedRun(runOwner),
      })),
    );
    const left: Record<string, { calls: number; runs: number }> = {};
    const rolledBack = testDb.transaction(async (tx) => {
      await remove(testTransaction(tx));
      const runIds = seeded.map(({ runId }) => runId);
      const runs = await tx
        .select({ runId: desktopRunnerRuns.runId })
        .from(desktopRunnerRuns)
        .where(inArray(desktopRunnerRuns.runId, runIds));
      const calls = await tx
        .select({ runId: desktopRunnerDocumentCalls.runId })
        .from(desktopRunnerDocumentCalls)
        .where(inArray(desktopRunnerDocumentCalls.runId, runIds));
      for (const { name, runId } of seeded) {
        left[name] = {
          calls: calls.filter((call) => call.runId === runId).length,
          runs: runs.filter((run) => run.runId === runId).length,
        };
      }
      tx.rollback();
    });
    expect(await rolledBack.catch((error: unknown) => error)).toBeInstanceOf(
      TransactionRollbackError,
    );
    return left;
  };

  const KEPT = { calls: 1, runs: 1 };
  const GONE = { calls: 0, runs: 0 };

  test("leaving an organization deletes them there, open document and changes included", async () => {
    const memberId =
      (
        await testDb
          .select({ id: member.id })
          .from(member)
          .where(
            and(
              eq(member.organizationId, owner.organizationId),
              eq(member.userId, owner.userId),
            ),
          )
      ).at(0)?.id ?? panic("The owner is a member");
    const left = await leftAfter(
      async (tx) =>
        await removeOrganizationMemberInTransaction(tx, {
          organizationId: owner.organizationId,
          memberId,
          userId: owner.userId,
          actor: { type: "user", userId: colleague.userId },
        }),
    );
    expect(left).toEqual({ colleague: KEPT, elsewhere: KEPT, owner: GONE });
  });

  test("deleting the account deletes them in every organization", async () => {
    const left = await leftAfter(
      async (tx) => await deleteDesktopRunners(tx, owner.userId),
    );
    expect(left).toEqual({ colleague: KEPT, elsewhere: GONE, owner: GONE });
  });
});
