import { setSystemTime } from "bun:test";
import * as v from "valibot";

import { SIGNAL_STATUS } from "@stll/api-contract/signals";

import { SIGNAL_EVENT_TYPE } from "@/api/db/schema";
import dismissSignal from "@/api/handlers/signals/dismissals/create";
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
  dismissSignal,
  "a dismissed signal leaves the open inbox with its reason, the one beside it stays, and dismissing it again or by another firm is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const inbox = await inboxSignals(actors);
    const input = (by: keyof typeof people, reason = "Already handled") =>
      request(dismissSignal, {
        by,
        method: "POST",
        route: "/v1/signals/:signalId/dismissals",
        params: { signalId: inbox.signal.id },
        body: v.parse(dismissSignal.config.body, { reason }),
      });
    const dismissed = {
      status: SIGNAL_STATUS.DISMISSED,
      dismissReason: "Already handled",
      resolvedAt: INBOX_NOW.toISOString(),
    };
    setSystemTime(INBOX_NOW);
    try {
      await expectRefusals(dismissSignal, inbox.read, [
        { input: input("intern"), refusal: FORBIDDEN },
      ]);
      await verify({
        read: inbox.read,
        before: inbox.before,
        refused: input("stranger"),
        refusal: SIGNAL_MISSING,
        retry: () => input("lawyer", " Already handled "),
        replay: "stored-response",
        success: inbox.answer(dismissed),
        after: {
          open: new Set([inbox.beside]),
          snoozed: new Set(),
          resolved: new Set([{ ...inbox.raised, ...dismissed }]),
          history: [
            {
              type: SIGNAL_EVENT_TYPE.DISMISSED,
              actorUserId: people.lawyer.userId,
              payload: { reason: "Already handled" },
            },
          ],
          events: inbox.events,
        },
      });
      await expectRefusals(dismissSignal, inbox.read, [
        { input: input("owner", "Another reason"), refusal: SIGNAL_RESOLVED },
      ]);
    } finally {
      setSystemTime();
    }
  },
);
