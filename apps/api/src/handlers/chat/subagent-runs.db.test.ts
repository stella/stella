import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import {
  CHAT_TOOL_EXECUTOR,
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
} from "@stll/api-contract/chat";

import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  CHAT_SUBAGENT_RUN_RETENTION_MS,
  chatSubagentRuns,
  entities,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import {
  CHAT_SUBAGENT_RUN_LEASE_MS,
  claimSubagentRun,
  peekSubagentRuns,
  readableSubagentDocuments,
  rebindSubagentTranscript,
  releaseSubagentRun,
  settleSubagentRun,
  startSubagentRun,
} from "./subagent-runs";
import type { SubagentRunOwner, SubagentRunReads } from "./subagent-runs";

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  await releaseRlsFixture();
});

type ActingMember = {
  userId: SafeId<"user">;
  workspaceIds: SafeId<"workspace">[];
};

/** The member's RLS-scoped handle, as a request of theirs holds it. */
const safeDbOf = ({ userId, workspaceIds }: ActingMember) =>
  safeDbFromScoped(
    driverScopedDb(createScopedDb(testDb, workspaceIds, ids.orgA, userId)),
  );

const ownerA1 = (): SubagentRunOwner => ({
  organizationId: ids.orgA,
  userId: ids.userA1,
  threadId: ids.chatThreadWorkspaceA1,
});

const memberA1 = (): ActingMember => ({
  userId: ids.userA1,
  workspaceIds: [ids.wsA1],
});

const unwrap = <T, E>(result: Result<T, E>): T =>
  Result.isOk(result)
    ? result.value
    : panic(`Unexpected failure: ${String(result.error)}`);

const INSTRUCTION_ID = Bun.randomUUIDv7();
const ANSWER_ID = Bun.randomUUIDv7();

/** A transcript as a run streams it: an instruction, a tool round trip, an answer. */
const streamedTranscript = (documentRef: string): ChatMessage[] => [
  {
    id: INSTRUCTION_ID,
    role: "user",
    parts: [{ type: "text", content: `Summarize ${documentRef}.` }],
  },
  {
    id: ANSWER_ID,
    role: "assistant",
    parts: [
      {
        type: "tool-call",
        id: "call-1",
        name: "execute_typescript",
        arguments: JSON.stringify({ typescriptCode: "return 1;" }),
        state: "input-complete",
        output: { result: `Read ${documentRef}: 12 clauses.` },
        metadata: {
          [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.server,
        },
      },
      { type: "text", content: `${documentRef} has 12 clauses.` },
    ],
  },
];

const startedRun = async () =>
  unwrap(
    await startSubagentRun({
      safeDb: safeDbOf(memberA1()),
      owner: ownerA1(),
      workspaceId: ids.wsA1,
      effort: "standard",
      modelId: null,
      documentScope: {
        type: "listed",
        documents: [{ entityId: ids.entityA1, workspaceId: ids.wsA1 }],
      },
    }),
  );

describe("a stored subagent run", () => {
  test("reloads the transcript it was settled with, refs rebound for a later turn", async () => {
    const run = await startedRun();
    const earlier = createChatRefRegistry();
    const ref = earlier.toEntityRef({
      entityId: ids.entityA1,
      workspaceId: ids.wsA1,
    });
    const transcript = streamedTranscript(ref);
    expect(
      unwrap(
        await settleSubagentRun({
          safeDb: safeDbOf(memberA1()),
          owner: ownerA1(),
          run,
          status: "completed",
          documentScope: run.documentScope,
          reads: run.reads,
          transcript,
          refRegistry: earlier,
        }),
      ),
    ).toBe(true);

    const claim = unwrap(
      await claimSubagentRun({
        safeDb: safeDbOf(memberA1()),
        owner: ownerA1(),
        runId: run.id,
      }),
    );
    const claimed =
      claim.type === "claimed"
        ? claim
        : panic(`The run was not claimed: ${claim.type}`);
    // The same turn's registry reads the reload exactly as it was streamed.
    expect(
      rebindSubagentTranscript({
        transcript: claimed.run.transcript,
        refBindings: claimed.run.refBindings,
        refRegistry: earlier,
      }),
    ).toEqual(transcript);
    // A later turn names the document by its own ref, never a stale one.
    const later = createChatRefRegistry();
    later.toEntityRef({ entityId: ids.entityA2, workspaceId: ids.wsA2 });
    const laterRef = later.toEntityRef({
      entityId: ids.entityA1,
      workspaceId: ids.wsA1,
    });
    expect(laterRef).not.toBe(ref);
    expect(
      rebindSubagentTranscript({
        transcript: claimed.run.transcript,
        refBindings: claimed.run.refBindings,
        refRegistry: later,
      }),
    ).toEqual(streamedTranscript(laterRef));
  });

  test("only its member, in its chat, can claim it", async () => {
    const run = await startedRun();
    await settleSubagentRun({
      safeDb: safeDbOf(memberA1()),
      owner: ownerA1(),
      run,
      status: "needs_input",
      documentScope: run.documentScope,
      reads: run.reads,
      transcript: [],
      refRegistry: createChatRefRegistry(),
    });

    const strangers: { owner: SubagentRunOwner; member: ActingMember }[] = [
      // Another member of the organization, in their own chat of the matter.
      {
        owner: {
          organizationId: ids.orgA,
          userId: ids.userA2,
          threadId: ids.chatThreadWorkspaceA1UserA2,
        },
        member: { userId: ids.userA2, workspaceIds: [ids.wsA1] },
      },
      // Another member naming the run's own chat.
      {
        owner: { ...ownerA1(), userId: ids.userA2 },
        member: { userId: ids.userA2, workspaceIds: [ids.wsA1] },
      },
      // The same member, from another chat.
      {
        owner: { ...ownerA1(), threadId: ids.chatThreadWorkspaceA2 },
        member: { userId: ids.userA1, workspaceIds: [ids.wsA2] },
      },
    ];
    for (const { owner, member } of strangers) {
      const claimed = unwrap(
        await claimSubagentRun({
          safeDb: safeDbOf(member),
          owner,
          runId: run.id,
        }),
      );
      expect(claimed.type).toBe("not_found");
    }
    const [row] = await testDb
      .select({ status: chatSubagentRuns.status })
      .from(chatSubagentRuns)
      .where(eq(chatSubagentRuns.id, run.id));
    expect(row?.status).toBe("needs_input");
  });

  test("a held run is busy, and a turn that lost its lease settles nothing", async () => {
    const run = await startedRun();
    await settleSubagentRun({
      safeDb: safeDbOf(memberA1()),
      owner: ownerA1(),
      run,
      status: "completed",
      documentScope: run.documentScope,
      reads: run.reads,
      transcript: [],
      refRegistry: createChatRefRegistry(),
    });
    const claim = async () =>
      unwrap(
        await claimSubagentRun({
          safeDb: safeDbOf(memberA1()),
          owner: ownerA1(),
          runId: run.id,
        }),
      );

    const first = await claim();
    expect(first.type).toBe("claimed");
    expect((await claim()).type).toBe("busy");
    // The original start's lease no longer holds the run.
    expect(
      unwrap(
        await settleSubagentRun({
          safeDb: safeDbOf(memberA1()),
          owner: ownerA1(),
          run,
          status: "failed",
          documentScope: run.documentScope,
          reads: run.reads,
          transcript: [],
          refRegistry: createChatRefRegistry(),
        }),
      ),
    ).toBe(false);
  });
});

const claimA1 = async (runId: SafeId<"chatSubagentRun">) =>
  unwrap(
    await claimSubagentRun({
      safeDb: safeDbOf(memberA1()),
      owner: ownerA1(),
      runId,
    }),
  );

describe("a run's lease", () => {
  test("a run whose turn died is claimable once its lease lapses", async () => {
    const run = await startedRun();
    expect((await claimA1(run.id)).type).toBe("busy");

    // The turn that started it stopped without settling, a lease ago.
    await testDb
      .update(chatSubagentRuns)
      .set({
        updatedAt: sql`now() - make_interval(secs => ${CHAT_SUBAGENT_RUN_LEASE_MS / 1000 + 1})`,
      })
      .where(eq(chatSubagentRuns.id, run.id));
    const reclaimed = await claimA1(run.id);
    const claimed =
      reclaimed.type === "claimed"
        ? reclaimed.run
        : panic(`The lapsed run was not claimed: ${reclaimed.type}`);

    const settle = async (leaseToken: SafeId<"chatSubagentRunLease">) =>
      unwrap(
        await settleSubagentRun({
          safeDb: safeDbOf(memberA1()),
          owner: ownerA1(),
          run: { id: run.id, leaseToken },
          status: "completed",
          documentScope: run.documentScope,
          reads: run.reads,
          transcript: [],
          refRegistry: createChatRefRegistry(),
        }),
      );
    // The dead turn's lease no longer settles it; the new claimant's does.
    expect(await settle(run.leaseToken)).toBe(false);
    expect(await settle(claimed.leaseToken)).toBe(true);
    expect((await claimA1(run.id)).type).toBe("claimed");
  });

  test.each(["completed", "running"] as const)(
    "a %s run untouched past its retention is expired, not claimed or busy",
    async (status) => {
      const run = await startedRun();
      const age = async (secs: number) =>
        await testDb
          .update(chatSubagentRuns)
          .set({
            status,
            updatedAt: sql`now() - make_interval(secs => ${secs})`,
          })
          .where(eq(chatSubagentRuns.id, run.id));
      const retentionSecs = CHAT_SUBAGENT_RUN_RETENTION_MS / 1000;

      await age(retentionSecs + 1);
      expect((await claimA1(run.id)).type).toBe("expired");
      // The refused claim leaves the row as the sweep will find it.
      expect(
        await testDb
          .select({ leaseToken: chatSubagentRuns.leaseToken })
          .from(chatSubagentRuns)
          .where(eq(chatSubagentRuns.id, run.id)),
      ).toEqual([{ leaseToken: run.leaseToken }]);

      await age(retentionSecs - 60);
      expect((await claimA1(run.id)).type).toBe("claimed");
    },
  );

  test("a run deleted before its claim is not found, not busy", async () => {
    const run = await startedRun();
    await testDb
      .delete(chatSubagentRuns)
      .where(eq(chatSubagentRuns.id, run.id));

    expect((await claimA1(run.id)).type).toBe("not_found");
  });
});

describe("what a run read", () => {
  test.each(["attributed", "unattributable"] as const)(
    "is kept with the run and returned to its next claimant: %s",
    async (attribution) => {
      // The fixture ids exist only once the database is set up.
      const reads: SubagentRunReads =
        attribution === "attributed"
          ? {
              type: "attributed",
              documentIds: [ids.entityA1],
              workspaceIds: [ids.wsA1],
            }
          : { type: "unattributable" };
      const run = await startedRun();
      await settleSubagentRun({
        safeDb: safeDbOf(memberA1()),
        owner: ownerA1(),
        run,
        status: "completed",
        documentScope: run.documentScope,
        reads,
        transcript: [],
        refRegistry: createChatRefRegistry(),
      });

      const claim = await claimA1(run.id);
      expect(claim.type === "claimed" ? claim.run.reads : null).toEqual(reads);
    },
  );

  test("a deleted document, or one moved to another matter, is no longer readable there", async () => {
    const insertDocument = async () => {
      const entityId = createSafeId<"entity">();
      await testDb
        .insert(entities)
        .values({ id: entityId, workspaceId: ids.wsA1, name: "Lease" });
      return entityId;
    };
    const deleted = await insertDocument();
    const moved = await insertDocument();
    const readable = async () =>
      unwrap(
        await readableSubagentDocuments({
          safeDb: safeDbOf({
            userId: ids.userA1,
            workspaceIds: [ids.wsA1, ids.wsA2],
          }),
          documentIds: [deleted, moved],
          workspaceIds: [ids.wsA1],
        }),
      ).map(({ entityId }) => entityId);
    expect(await readable()).toEqual([deleted, moved]);

    await testDb.delete(entities).where(eq(entities.id, deleted));
    await testDb
      .update(entities)
      .set({ workspaceId: ids.wsA2 })
      .where(eq(entities.id, moved));

    expect(await readable()).toEqual([]);
    await testDb.delete(entities).where(eq(entities.id, moved));
  });
});

describe("a run released without a step", () => {
  test("keeps its transcript, refs and reads as stored", async () => {
    const run = await startedRun();
    const earlier = createChatRefRegistry();
    const ref = earlier.toEntityRef({
      entityId: ids.entityA1,
      workspaceId: ids.wsA1,
    });
    const reads = { type: "unattributable" as const };
    unwrap(
      await settleSubagentRun({
        safeDb: safeDbOf(memberA1()),
        owner: ownerA1(),
        run,
        status: "completed",
        documentScope: run.documentScope,
        reads,
        transcript: streamedTranscript(ref),
        refRegistry: earlier,
      }),
    );
    const claimedOf = async () => {
      const claim = await claimA1(run.id);
      return claim.type === "claimed"
        ? claim.run
        : panic(`The run was not claimed: ${claim.type}`);
    };
    const held = await claimedOf();

    expect(
      unwrap(
        await releaseSubagentRun({
          safeDb: safeDbOf(memberA1()),
          owner: ownerA1(),
          run: held,
          status: "failed",
        }),
      ),
    ).toBe(true);

    const [row] = await testDb
      .select({ status: chatSubagentRuns.status })
      .from(chatSubagentRuns)
      .where(eq(chatSubagentRuns.id, run.id));
    expect(row?.status).toBe("failed");
    const again = await claimedOf();
    expect({
      transcript: again.transcript,
      refBindings: again.refBindings,
      reads: again.reads,
    }).toEqual({
      transcript: held.transcript,
      refBindings: held.refBindings,
      reads,
    });
  });
});

describe("pricing a continuation before claiming it", () => {
  test("reads the effort and model of the member's own runs only", async () => {
    const run = await startedRun();
    const peek = async (owner: SubagentRunOwner, member: ActingMember) =>
      unwrap(
        await peekSubagentRuns({
          safeDb: safeDbOf(member),
          owner,
          runIds: [run.id],
        }),
      );

    expect([...(await peek(ownerA1(), memberA1())).entries()]).toEqual([
      [run.id, { effort: "standard", modelId: null }],
    ]);
    expect(
      (
        await peek(
          { ...ownerA1(), userId: ids.userA2 },
          { userId: ids.userA2, workspaceIds: [ids.wsA1] },
        )
      ).size,
    ).toBe(0);
  });
});

describe("the documents a subagent may read", () => {
  test("are exactly the listed ones its member can open in the turn's matters", async () => {
    const listed = [ids.entityA1, ids.entityA2, ids.entityB1];
    const matterSets: SafeId<"workspace">[][] = [
      [],
      [ids.wsA1],
      [ids.wsA2],
      [ids.wsA1, ids.wsA2],
    ];
    for (const workspaceIds of matterSets) {
      const readable = unwrap(
        await readableSubagentDocuments({
          safeDb: safeDbOf({ userId: ids.userA1, workspaceIds }),
          documentIds: listed,
          workspaceIds,
        }),
      );
      const expected = [
        { entityId: ids.entityA1, workspaceId: ids.wsA1 },
        { entityId: ids.entityA2, workspaceId: ids.wsA2 },
      ].filter(({ workspaceId }) => workspaceIds.includes(workspaceId));
      expect(readable).toEqual(expected);
    }
  });

  test("a matter the member lost access to since the start is not read again", async () => {
    // The turn authorizes the matter, but the member's own scope no longer
    // holds it: RLS hides the document whatever the turn asks for.
    const readable = unwrap(
      await readableSubagentDocuments({
        safeDb: safeDbOf({ userId: ids.userA1, workspaceIds: [] }),
        documentIds: [ids.entityA1],
        workspaceIds: [toSafeId<"workspace">(ids.wsA1)],
      }),
    );
    expect(readable).toEqual([]);
  });
});
