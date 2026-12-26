import { setSystemTime } from "bun:test";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { SIGNAL_STATUS } from "@stll/api-contract/signals";

import { SIGNAL_EVENT_TYPE } from "@/api/db/schema";
import snoozeSignal from "@/api/handlers/signals/snoozes/create";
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
  snoozeSignal,
  "a snoozed signal leaves the open inbox until its time and then returns, and a time already past changes nothing",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const inbox = await inboxSignals(actors);
    const until = "2026-03-03T08:00:00.000Z";
    const input = (by: keyof typeof people, time = until) =>
      request(snoozeSignal, {
        by,
        method: "POST",
        route: "/v1/signals/:signalId/snoozes",
        params: { signalId: inbox.signal.id },
        body: v.parse(snoozeSignal.config.body, { until: time }),
      });
    const snoozed = { status: SIGNAL_STATUS.SNOOZED, snoozedUntil: until };
    const after = {
      open: new Set([inbox.beside]),
      snoozed: new Set([{ ...inbox.raised, ...snoozed }]),
      resolved: new Set(),
      history: [
        {
          type: SIGNAL_EVENT_TYPE.SNOOZED,
          actorUserId: people.lawyer.userId,
          payload: { until },
        },
      ],
      events: inbox.events,
    };
    setSystemTime(INBOX_NOW);
    try {
      await expectRefusals(snoozeSignal, inbox.read, [
        { input: input("intern"), refusal: FORBIDDEN },
        { input: input("stranger"), refusal: SIGNAL_MISSING },
      ]);
      await verify({
        read: inbox.read,
        before: inbox.before,
        refused: input("lawyer", "2026-03-02T08:59:59.000Z"),
        refusal: {
          code: 400,
          response: { message: "Snooze time must be in the future" },
        },
        retry: () => input("lawyer"),
        replay: "stored-response",
        success: inbox.answer(snoozed),
        after,
      });
      setSystemTime(new Date("2026-03-03T08:00:01Z"));
      deepStrictEqual(await inbox.read(), {
        ...after,
        open: new Set([{ ...inbox.raised, ...snoozed }, inbox.beside]),
        snoozed: new Set(),
      });
    } finally {
      setSystemTime();
    }
  },
);
