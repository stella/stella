import { Result } from "better-result";
import { expect, test } from "bun:test";

import { ApiRequestError } from "@/state/api-request";

import { createChatTitle } from "./chat-title";

const titled = (...titles: (string | null)[]) => {
  const answers = [...titles];
  return createChatTitle({
    fallback: "New chat",
    readNewest: async () => {
      const title = answers.shift();
      if (title === null) {
        return Result.err(new ApiRequestError({ message: "no", status: 500 }));
      }
      return Result.ok({
        threads: [
          { id: "other", title: "Lease" },
          ...(title === undefined ? [] : [{ id: "t1", title }]),
        ],
      });
    },
    threadId: "t1",
  });
};

test("a new chat takes the server's title once it has one", async () => {
  const title = titled("", "Notice period in the lease");
  expect(await title.known()).toBe("New chat");
  expect(await title.read()).toBe("New chat");
  expect(await title.read()).toBe("Notice period in the lease");
});

test("a failed read, or a chat no longer among the newest, keeps the title", async () => {
  const title = titled("Notice period", null);
  await title.read();
  expect(await title.read()).toBe("Notice period");
  expect(await title.read()).toBe("Notice period");
});
