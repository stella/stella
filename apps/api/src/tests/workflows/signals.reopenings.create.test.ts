import { setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";

import { SIGNAL_STATUS, SUGGESTION_KIND } from "@stll/api-contract/signals";

import { SIGNAL_EVENT_TYPE, signals } from "@/api/db/schema";
import reopenSignal from "@/api/handlers/signals/reopenings/create";
import {
  INBOX_NOW,
  inboxSignals,
  SIGNAL_MISSING,
  SIGNAL_RESOLVED,
} from "@/api/tests/helpers/inbox-signals-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  reopenSignal,
  "a dismissed signal is open again without its reason, and one that became a task, is open or belongs to another firm is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids, testDb } = actors;
    const inbox = await inboxSignals(actors);
    const set = async (state: Partial<typeof signals.$inferInsert>) => {
      await testDb
        .update(signals)
        .set(state)
        .where(eq(signals.id, inbox.signal.id));
    };
    const input = (by: keyof typeof people) =>
      request(reopenSignal, {
        by,
        method: "POST",
        route: "/v1/signals/:signalId/reopenings",
        params: { signalId: inbox.signal.id },
      });
    const dismissed = {
      status: SIGNAL_STATUS.DISMISSED,
      dismissReason: "Already handled",
    };
    setSystemTime(INBOX_NOW);
    try {
      await set({
        status: SIGNAL_STATUS.ACCEPTED,
        resolvedAt: INBOX_NOW,
        acceptedResult: {
          suggestionKind: SUGGESTION_KIND.CREATE_TASK,
          result: {
            type: "entity",
            entityId: ids.entityA1,
            workspaceId: ids.wsA1,
          },
        },
      });
      await expectRefusals(reopenSignal, inbox.read, [
        {
          input: input("lawyer"),
          refusal: {
            code: 409,
            response: {
              code: "signal_became_work",
              message:
                "This item became a task or a matter; open that again instead",
            },
          },
        },
      ]);
      await set({ ...dismissed, resolvedAt: INBOX_NOW, acceptedResult: null });
      await expectRefusals(reopenSignal, inbox.read, [
        { input: input("intern"), refusal: FORBIDDEN },
      ]);
      await verify({
        read: inbox.read,
        before: {
          ...inbox.before,
          open: new Set([inbox.beside]),
          resolved: new Set([
            {
              ...inbox.raised,
              ...dismissed,
              resolvedAt: INBOX_NOW.toISOString(),
            },
          ]),
        },
        refused: input("stranger"),
        refusal: SIGNAL_MISSING,
        retry: () => input("lawyer"),
        replay: "stored-response",
        success: inbox.answer({}),
        after: {
          ...inbox.before,
          history: [
            {
              type: SIGNAL_EVENT_TYPE.REOPENED,
              actorUserId: people.lawyer.userId,
              payload: null,
            },
          ],
          events: inbox.events,
        },
      });
      await expectRefusals(reopenSignal, inbox.read, [
        { input: input("owner"), refusal: SIGNAL_RESOLVED },
      ]);
    } finally {
      setSystemTime();
    }
  },
);
