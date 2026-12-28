import { expect, test } from "bun:test";

import { createInvoicePrintSession } from "./session";

test("a failed launch neither starts a renderer nor prevents another attempt", async () => {
  let attempts = 0;
  const session = createInvoicePrintSession({
    host: {
      launch: () => {
        attempts += 1;
        throw new TypeError("private launch diagnostic");
      },
      drainStreamTail: async () => {
        throw new TypeError("no child stream exists");
      },
    },
  });
  const render = async () =>
    await session.render({
      template: "test",
      inputs: {},
      files: {},
      format: "pdf",
    });
  const outcomes = await Promise.all([render(), render()]);
  await session.close();
  expect(attempts).toBe(2);
  expect(session.renderers()).toEqual({ started: 0, exited: 0, pid: null });
  for (const outcome of outcomes) {
    expect(outcome).toMatchObject({ status: "rejected", reason: "crashed" });
    expect(outcome).not.toHaveProperty("exit");
    expect(JSON.stringify(outcome)).not.toContain("private launch diagnostic");
  }
});
