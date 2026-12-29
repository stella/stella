import { panic } from "better-result";
import { afterEach, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  assertProperty,
  failAfterTimeLimit,
  propertyTestTimeout,
} from "@stll/property-testing";

import { duringPageWork, pageWorkUnderWay } from "@/lib/account/page-work";

import { registerOpenWork, registerOpenWorkQuestion } from "./open-work";
import { settleBeforeSessionChange } from "./settle-open-work";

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

/** Below the test's own limit, so that no further case runs after it. */
const RUN_TIME_LIMIT_MS = 4000;

/** Gives up what the last case still waits for and ends its open work. */
let endCase = async (): Promise<void> => undefined;

afterEach(async () => {
  await endCase();
});

test("the session changes once all open work is settled, and otherwise nothing is sent", async () => {
  // Every case would wait for work that another test left open.
  expect([...pageWorkUnderWay()]).toEqual([]);
  await assertProperty(
    "the session changes once all open work is settled, and otherwise nothing is sent",
    fc.property(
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
        let cancelWait = () => {};
        close.push(
          registerOpenWorkQuestion({
            ask: async ({ isAtRisk, risk }) => {
              if (!isAtRisk()) {
                return "leave";
              }
              log.push(`ask about ${risk}`);
              return await Promise.resolve(choiceForTheRest);
            },
            showWait: ({ work: awaited, cancel }) => {
              cancelWait = cancel;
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

        const changing = settleBeforeSessionChange(async () => {
          log.push("change");
          return await Promise.resolve("changed");
        });
        endCase = async () => {
          cancelWait();
          for (const closeOne of close) {
            closeOne();
          }
          file.resolve("prepared");
          await Promise.all([changing, preparing]);
        };
        const outcome = await changing;
        await endCase();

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
    { plugins: [failAfterTimeLimit(propertyTestTimeout(RUN_TIME_LIMIT_MS))] },
  );
});
