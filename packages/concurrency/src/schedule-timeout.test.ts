import { expect, test } from "bun:test";

import { scheduleTimeout } from "./schedule-timeout";

test("a scheduled callback runs once and a cancelled one never does", async () => {
  const ran: string[] = [];
  const last = Promise.withResolvers<undefined>();
  const cancel = scheduleTimeout(() => {
    ran.push("cancelled");
  }, 1);
  scheduleTimeout(() => {
    ran.push("kept");
  }, 1);
  scheduleTimeout(() => last.resolve(undefined), 2);
  cancel();
  await last.promise;
  expect(ran).toEqual(["kept"]);
});
