import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { getAuth } from "@/api/lib/auth";

test("the account preference accepts turning memory in answers on and off", async () => {
  const before = getAuth().options.databaseHooks.user.update.before;
  for (const memoryInAnswers of [true, false]) {
    const result = await before({ memoryInAnswers }, null);
    expect(result.data["memoryInAnswers"]).toBe(memoryInAnswers);
  }
});

test.each(["false", "", 0, 1, null, { enabled: false }])(
  "the account preference rejects a memory in answers value that is not true or false: %j",
  async (memoryInAnswers) => {
    const before = getAuth().options.databaseHooks.user.update.before;
    expect(await rejectionOf(before({ memoryInAnswers }, null))).toMatchObject({
      status: "BAD_REQUEST",
      body: { message: "Use memory in answers must be true or false" },
    });
  },
);
