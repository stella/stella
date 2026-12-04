import { TaggedError } from "better-result";
import { expect, test } from "bun:test";

import { createSbirkaRequestBudget } from "./sbirka-request-budget";

const actor = { userId: "user-a", organizationId: "org-a" };

class BudgetStoreOffline extends TaggedError("BudgetStoreOffline")<{
  message: string;
}> {}

const offline = () => new BudgetStoreOffline({ message: "Store offline" });

const brokenStore = async () => await Promise.reject(offline());

test("refuses new upstream requests when the shared counter is unreadable", async () => {
  const budget = createSbirkaRequestBudget({
    now: () => 0,
    slot: "unit-counter-unavailable",
    client: brokenStore,
  });
  expect(await budget.reserveRequest(actor)).toEqual({
    allowed: false,
    retryAfterSeconds: 30,
  });
});

test("keeps an upstream pause when its first shared write fails", async () => {
  let now = 0;
  let confirmed = false;
  let available = false;
  const budget = createSbirkaRequestBudget({
    now: () => now,
    slot: "unit-cooldown-unavailable",
    client: async () => {
      if (!available) {
        return await brokenStore();
      }
      return {
        send: (_command, args) => {
          if (args.at(1) === "1") {
            confirmed = true;
            expect(args.at(-1)).toBe("40000");
            return 1;
          }
          expect(confirmed).toBe(true);
          return 39_999;
        },
      };
    },
  });
  const blocked = await budget.onBlocked(45);
  expect(blocked.isErr() && blocked.error.cause).toBeInstanceOf(
    BudgetStoreOffline,
  );
  available = true;
  now = 5000;
  expect(await budget.reserveRequest(actor)).toEqual({
    allowed: false,
    retryAfterSeconds: 40,
  });
  expect(await budget.reserveRequest(actor)).toEqual({
    allowed: false,
    retryAfterSeconds: 40,
  });
});
