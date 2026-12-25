import { panic } from "better-result";
import { expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  registerOpenWork,
  registerOpenWorkQuestion,
  settleBeforeSessionChange,
} from "./settle-open-work";

const choice = fc.constantFrom("leave", "stay");
const openWork = fc.oneof(
  fc.record({ asks: fc.constant("itself"), choice }),
  fc.record({
    asks: fc.constant("when-not-saved"),
    isUnsaved: fc.boolean(),
    save: fc.constantFrom("stores all", "stores a part", "fails"),
  }),
  fc.record({ asks: fc.constant("with-the-rest"), isUnsaved: fc.boolean() }),
);

test("the session changes once all open work is settled, and otherwise nothing is sent", async () => {
  await assertProperty(
    "the session changes once all open work is settled, and otherwise nothing is sent",
    fc.asyncProperty(
      fc.array(openWork, { maxLength: 6 }),
      choice,
      async (works, choiceForTheRest) => {
        const log: string[] = [];
        const close = works.map((work, index) => {
          switch (work.asks) {
            case "itself":
              return registerOpenWork({
                asks: work.asks,
                ask: async () => {
                  log.push(`ask ${index}`);
                  return await Promise.resolve(work.choice);
                },
              });
            case "when-not-saved":
              return registerOpenWork({
                asks: work.asks,
                isUnsaved: () => work.isUnsaved,
                save: async () => {
                  log.push(`save ${index}`);
                  await Promise.resolve();
                  return work.save === "fails"
                    ? panic("The save failed")
                    : work.save === "stores all";
                },
              });
            case "with-the-rest":
              return registerOpenWork({
                asks: work.asks,
                isUnsaved: () => work.isUnsaved,
              });
            default:
              work satisfies never;
              return panic("Unhandled open work");
          }
        });
        close.push(
          registerOpenWorkQuestion({
            ask: async () => {
              log.push("ask about the rest");
              return await Promise.resolve(choiceForTheRest);
            },
            prepare: () => undefined,
            showWait: () => () => undefined,
          }),
        );

        const outcome = await settleBeforeSessionChange(async () => {
          log.push("change");
          return await Promise.resolve("changed");
        });
        for (const closeOne of close) {
          closeOne();
        }

        const expected: string[] = [];
        const numbered = works.map((work, index) => ({ work, index }));
        const stays = numbered.find(
          ({ work }) => work.asks === "itself" && work.choice === "stay",
        );
        for (const { work, index } of numbered) {
          if (
            work.asks === "itself" &&
            (stays === undefined || index <= stays.index)
          ) {
            expected.push(`ask ${index}`);
          }
        }
        let isLeft = stays === undefined;
        if (isLeft) {
          let isAnyLeftUnsaved = false;
          for (const { work, index } of numbered) {
            if (work.asks === "itself" || !work.isUnsaved) {
              continue;
            }
            if (work.asks === "when-not-saved") {
              expected.push(`save ${index}`);
            }
            isAnyLeftUnsaved ||=
              work.asks === "with-the-rest" || work.save !== "stores all";
          }
          if (isAnyLeftUnsaved) {
            expected.push("ask about the rest");
            isLeft = choiceForTheRest === "leave";
          }
        }
        if (isLeft) {
          expected.push("change");
        }
        expect(log).toEqual(expected);
        expect(outcome).toEqual(
          isLeft ? { type: "ran", result: "changed" } : { type: "stayed" },
        );
      },
    ),
  );
});
