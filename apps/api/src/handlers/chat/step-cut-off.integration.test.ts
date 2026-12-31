import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { createTestState } from "@stll/test-state";

import { chatThreads, chatToolGrants } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { WEB_SEARCH_TOOL_NAME } from "@/api/handlers/chat/tools/web-search-tools";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await fixture.testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const DONE = { finishReason: "stop", text: "Done.", type: "text" } as const;

const openChat = async ({
  duringApprovedCall,
  plainRuns,
}: Pick<Parameters<typeof createApprovalHarness>[0], "duringApprovedCall"> & {
  /** The searches that ran, by query. */
  plainRuns: string[];
}) => {
  const { ids, testDb } = fixture;
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  const harness = createApprovalHarness({
    duringApprovedCall,
    ids,
    model: installScriptedProvider({ testState }),
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    sources: {
      web: {
        urlFetcher: null,
        webSearchProvider: {
          name: "tavily",
          search: async ({ query }) => {
            plainRuns.push(query);
            return await Promise.resolve({ results: [] });
          },
        },
      },
    },
    testDb,
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  const page = await harness.openWebClient(threadId);
  return { harness, page, threadId };
};

/** How the turn ends that the member's last answer starts. */
const ENDINGS = ["lost", "stopped", "failed-before-start"] as const;
type Ending = (typeof ENDINGS)[number];

/** What a step's call waits on: nothing, or the member, who answers so. */
type CallKind = "plain" | "allowed" | "denied";

type CutOffStep = { ending: Ending; kinds: readonly CallKind[] };

const goesOnAfter = async ({ ending, kinds }: CutOffStep) => {
  let stop = async () => await Promise.resolve();
  const plainRuns: string[] = [];
  const { harness, page, threadId } = await openChat({
    duringApprovedCall: async () => await stop(),
    plainRuns,
  });
  try {
    await page.setWebSearch(true);
    // Under the chat's own permission a search runs without a card.
    await fixture.testDb.insert(chatToolGrants).values({
      chatThreadId: threadId,
      organizationId: fixture.ids.orgA,
      scope: "conversation",
      toolName: WEB_SEARCH_TOOL_NAME,
      userId: fixture.ids.userA1,
    });
    const calls = kinds.map((kind, index) => ({
      callId: `call-${index}`,
      kind,
    }));
    harness.script(threadId, [
      {
        toolCalls: calls.map(({ callId, kind }) =>
          kind === "plain"
            ? {
                arguments: JSON.stringify({ query: callId }),
                toolCallId: callId,
                toolName: WEB_SEARCH_TOOL_NAME,
              }
            : {
                arguments: approvalToolArguments(callId),
                toolCallId: callId,
                toolName: APPROVAL_TOOL_NAME,
              },
        ),
        type: "step",
      },
    ]);
    await page.sendUserMessage(Bun.randomUUIDv7(), "Delete them");

    const stopTurn = async () => {
      const turn = await fixture.testDb.query.chatTurns.findFirst({
        columns: { id: true },
        orderBy: { createdAt: "desc" },
        where: { threadId: { eq: threadId } },
      });
      const stopped = await harness.stopTurn({
        threadId,
        turnId: turn?.id ?? panic("Expected the running turn"),
      });
      expect(stopped.status).toBe(200);
    };
    const cards = calls.filter(({ kind }) => kind !== "plain");
    for (const [index, { callId, kind }] of cards.entries()) {
      if (index === cards.length - 1) {
        switch (ending) {
          case "lost":
            harness.script(threadId, [{ type: "stall" }]);
            harness.crashDuringNextRequest(threadId);
            break;
          case "stopped":
            // Pressed while an allowed call runs: the model is asked no more.
            stop = stopTurn;
            break;
          case "failed-before-start":
            harness.refuseNextStream(threadId);
            break;
          default:
            ending satisfies never;
            panic("Unhandled ending");
        }
      }
      // db-await-in-loop: the member answers one card after the other
      await page.approve(callId, kind === "allowed");
    }
    await harness.awaitSettledTurns(threadId);
    // Each tool counts its own runs, whatever is stored of them.
    const runsOf = () => [...plainRuns, ...harness.executions];
    const ran = runsOf();
    expect(ran).toEqual([...new Set(ran)]);
    expect(plainRuns).toEqual(
      calls.flatMap(({ callId, kind }) => (kind === "plain" ? [callId] : [])),
    );

    for (const text of ["Go on", "And now?"]) {
      harness.script(threadId, [DONE]);
      // db-await-in-loop: the second message follows the first one's answer
      await page.sendUserMessage(Bun.randomUUIDv7(), text);
      // db-await-in-loop: as above
      await harness.awaitSettledTurns(threadId);
      // db-await-in-loop: as above
      const { metadata } = await harness.lastAssistant(threadId);
      expect({ ending, kinds, outcome: metadata?.turnOutcome }).toEqual({
        ending,
        kinds,
        outcome: { type: "completed" },
      });
      // The engine writes this for a call that the request leaves unanswered.
      expect(harness.promptsOf(threadId).at(-1)?.join("\n")).not.toContain(
        "No result provided",
      );
    }
    expect(runsOf()).toEqual(ran);
  } finally {
    page.dispose();
    await harness.close();
  }
};

describe("a chat goes on after its turn ended inside a step", () => {
  test.each(ENDINGS)(
    "a finished call beside two allowed ones: %s",
    async (ending) => {
      await goesOnAfter({ ending, kinds: ["plain", "allowed", "allowed"] });
    },
  );

  // timeout: 6 generated steps, each ended and followed by two more turns.
  test(
    "a chat goes on after any step that was cut off",
    async () => {
      const kind = fc.constantFrom<CallKind[]>("plain", "allowed", "denied");
      await assertProperty(
        "a chat goes on after any step that was cut off",
        fc.property(
          fc.record({
            ending: fc.constantFrom(...ENDINGS),
            kinds: fc
              .tuple(
                fc.array(kind, { maxLength: 2 }),
                fc.array(kind, { maxLength: 1 }),
              )
              .map(([before, after]): CallKind[] => [
                ...before,
                "allowed",
                ...after,
              ]),
          }),
          goesOnAfter,
        ),
        { numRuns: 6 },
      );
    },
    propertyTestTimeout(120_000),
  );
});
