import { afterEach, expect, mock, spyOn, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { processChatTurnOwnership } from "@/api/handlers/chat/chat-turn-run";
import { toSafeId } from "@/api/lib/branded-types";
import { assertNoOpenChatRuns } from "@/api/tests/helpers/open-chat-runs";

afterEach(() => {
  mock.restore();
});

test("a chat run still open is refused with its thread's name", async () => {
  await assertNoOpenChatRuns();

  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  spyOn(processChatTurnOwnership, "runThreadIds").mockReturnValue([threadId]);
  const refusal = await rejectionOf(assertNoOpenChatRuns());
  expect(String(refusal)).toContain(threadId);
});
