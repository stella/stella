import { setSystemTime } from "bun:test";
import * as v from "valibot";

import { SIGNAL_EVENT_TYPE } from "@/api/db/schema";
import assignSignal from "@/api/handlers/signals/assignments/create";
import {
  INBOX_NOW,
  inboxSignals,
  SIGNAL_MISSING,
} from "@/api/tests/helpers/inbox-signals-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  assignSignal,
  "an assigned signal stays open with the colleague's name on it, and a person outside the firm cannot be given one",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const inbox = await inboxSignals(actors);
    const input = (
      by: keyof typeof people,
      assignee: keyof typeof people = "lawyer",
    ) =>
      request(assignSignal, {
        by,
        method: "POST",
        route: "/v1/signals/:signalId/assignments",
        params: { signalId: inbox.signal.id },
        body: v.parse(assignSignal.config.body, {
          assigneeUserId: people[assignee].userId,
        }),
      });
    const assigned = { assigneeUserId: people.lawyer.userId };
    setSystemTime(INBOX_NOW);
    try {
      await expectRefusals(assignSignal, inbox.read, [
        { input: input("intern"), refusal: FORBIDDEN },
        { input: input("stranger", "stranger"), refusal: SIGNAL_MISSING },
      ]);
      await verify({
        read: inbox.read,
        before: inbox.before,
        refused: input("lawyer", "stranger"),
        refusal: {
          code: 400,
          response: {
            message: "Assignee is not a member of this organization",
          },
        },
        retry: () => input("lawyer"),
        replay: "stored-response",
        success: { ...inbox.answer(assigned), assigneeUserName: "Admin" },
        after: {
          ...inbox.before,
          open: new Set([{ ...inbox.raised, ...assigned }, inbox.beside]),
          history: [
            {
              type: SIGNAL_EVENT_TYPE.ASSIGNED,
              actorUserId: people.lawyer.userId,
              payload: assigned,
            },
          ],
          events: inbox.events,
        },
      });
    } finally {
      setSystemTime();
    }
  },
);
