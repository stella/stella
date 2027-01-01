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
import { OPEN_WORK_LOCK } from "./open-work-flag";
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

/** What the tabs of the browser hold. */
const setLocksHeld = (names: readonly string[]) => {
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      query: async () =>
        await Promise.resolve({ held: names.map((name) => ({ name })) }),
    },
  });
};

afterEach(async () => {
  await endCase();
  Reflect.deleteProperty(navigator, "locks");
});

test("the session changes once all open work is settled, and otherwise nothing is sent", async () => {
  // Every case would wait for work that another test left open.
  expect([...pageWorkUnderWay()]).toEqual([]);
  await assertProperty(
    "the session changes once all open work is settled, and otherwise nothing is sent",
    fc.property(
      fc.array(openWork, { maxLength: 6 }),
      choice,
      fc.constantFrom("sign-out", "organization"),
      fc.boolean(),
      async (works, choiceForTheRest, kind, isFlagUp) => {
        setLocksHeld(isFlagUp ? [OPEN_WORK_LOCK, "another"] : ["another"]);
        // Only a sign-out takes the work of the other tabs with it.
        const isElsewhere = isFlagUp && kind === "sign-out";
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
            ask: async ({ readRisk }) => {
              const risk = readRisk();
              if (risk === null) {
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
        }, kind);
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
        // With work in another tab, one question covers the editors as well.
        const asksItself = (work: (typeof works)[number]) =>
          work.asks === "itself" && !isElsewhere;
        const stays = numbered.find(
          ({ work }) =>
            work.asks === "itself" &&
            asksItself(work) &&
            work.isUnsaved &&
            work.choice === "stay",
        );
        for (const { work, index } of numbered) {
          if (
            asksItself(work) &&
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
            isAnyUnsaved ||= asksItself(work)
              ? !work.isUnsaved && work.isTypedInWait
              : work.isTypedInWait ||
                (work.asks !== "when-not-saved" && work.isUnsaved);
          }
          if (isElsewhere) {
            expected.push(
              `ask about ${isAnyNotSaved || isAnyUnsaved ? "both-tabs" : "other-tab"}`,
            );
            isLeft = choiceForTheRest === "leave";
          } else if (isAnyNotSaved || isAnyUnsaved) {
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
