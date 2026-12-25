import { panic } from "better-result";
import { expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { duringPageWork } from "@/lib/account/page-work";

import {
  registerOpenWork,
  registerOpenWorkQuestion,
  settleBeforeSessionChange,
} from "./settle-open-work";

const choice = fc.constantFrom("leave", "stay");
const texts = { isUnsaved: fc.boolean(), isTypedInWait: fc.boolean() };
const openWork = fc.oneof(
  fc.record({ asks: fc.constant("itself"), ...texts, choice }),
  fc.record({
    asks: fc.constant("when-not-saved"),
    ...texts,
    save: fc.constantFrom("stores all", "stores a part", "fails"),
  }),
  fc.record({ asks: fc.constant("with-the-rest"), ...texts }),
);

test("the session changes once all open work is settled, and otherwise nothing is sent", async () => {
  await assertProperty(
    "the session changes once all open work is settled, and otherwise nothing is sent",
    fc.asyncProperty(
      fc.array(openWork, { maxLength: 6 }),
      choice,
      async (works, choiceForTheRest) => {
        const log: string[] = [];
        const unsaved = new Set(
          works.flatMap((work, index) => (work.isUnsaved ? [index] : [])),
        );
        const file = Promise.withResolvers<string>();
        const preparing = duringPageWork(
          "download",
          async () => await file.promise,
        );
        const close = works.map((work, index) => {
          const isUnsaved = () => unsaved.has(index);
          switch (work.asks) {
            case "itself":
              return registerOpenWork({
                asks: work.asks,
                isUnsaved,
                ask: async () => {
                  log.push(`ask ${index}`);
                  return await Promise.resolve(work.choice);
                },
              });
            case "when-not-saved":
              return registerOpenWork({
                asks: work.asks,
                isUnsaved,
                save: async () => {
                  log.push(`save ${index}`);
                  await Promise.resolve();
                  if (work.save === "stores all") {
                    unsaved.delete(index);
                  }
                  return work.save === "fails"
                    ? panic("The save failed")
                    : work.save === "stores all";
                },
              });
            case "with-the-rest":
              return registerOpenWork({ asks: work.asks, isUnsaved });
            default:
              work satisfies never;
              return panic("Unhandled open work");
          }
        });
        close.push(
          registerOpenWorkQuestion({
            ask: async ({ isAtRisk, risk }) => {
              if (!isAtRisk()) {
                return "leave";
              }
              log.push(`ask about ${risk}`);
              return await Promise.resolve(choiceForTheRest);
            },
            prepare: () => undefined,
            showWait: ({ work: awaited }) => {
              if (awaited === "download") {
                for (const [index, work] of works.entries()) {
                  if (work.isTypedInWait) {
                    unsaved.add(index);
                  }
                }
                file.resolve("prepared");
              }
              return () => undefined;
            },
          }),
        );

        const outcome = await settleBeforeSessionChange(async () => {
          log.push("change");
          return await Promise.resolve("changed");
        });
        for (const closeOne of close) {
          closeOne();
        }
        file.resolve("prepared");
        await preparing;

        const expected: string[] = [];
        const numbered = works.map((work, index) => ({ work, index }));
        const stays = numbered.find(
          ({ work }) =>
            work.asks === "itself" && work.isUnsaved && work.choice === "stay",
        );
        for (const { work, index } of numbered) {
          if (
            work.asks === "itself" &&
            work.isUnsaved &&
            (stays === undefined || index <= stays.index)
          ) {
            expected.push(`ask ${index}`);
          }
        }
        let isLeft = stays === undefined;
        if (isLeft) {
          let isAnyNotSaved = false;
          let isAnyUnsaved = false;
          for (const { work, index } of numbered) {
            if (work.asks === "when-not-saved" && work.isUnsaved) {
              expected.push(`save ${index}`);
              isAnyNotSaved ||= work.save !== "stores all";
            }
            // An editor that was left is not asked about once more.
            isAnyUnsaved ||=
              work.asks === "itself"
                ? !work.isUnsaved && work.isTypedInWait
                : work.isTypedInWait ||
                  (work.asks === "with-the-rest" && work.isUnsaved);
          }
          if (isAnyNotSaved || isAnyUnsaved) {
            expected.push(
              `ask about ${isAnyNotSaved ? "unfinished-work" : "unsaved-changes"}`,
            );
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
