import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { VISUAL_PREVIEW_TOOL_NAME } from "@stll/api-contract/visual-preview";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import { chatThreads, userFiles } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });

// A view called beside an approval is built once the approval is answered.
// The page then shows it, and a reload shows the same: the harness compares
// the two after every step.

const VISUAL_CALL_ID = "call-visual";
const APPROVAL_CALL_ID = "call-approval";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
let fileStore: FakeS3;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  // A turn offers the tool only where the deployment has the feature, and to
  // a verified member.
  testState.setConfig("FEATURE_GENERATED_VIEWS", true);
  fileStore = startFakeS3();
  fixture = await getRlsFixture();
  await fixture.testDb
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, fixture.ids.userA1));
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await fixture.testDb
      .delete(userFiles)
      .where(inArray(userFiles.threadId, seededThreadIds));
    await fixture.testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await fixture.testDb
    .update(user)
    .set({ emailVerified: false })
    .where(eq(user.id, fixture.ids.userA1));
  await releaseRlsFixture();
  fileStore.stop();
});

const cardsOf = (
  messages: readonly { parts: readonly { type: string }[] }[],
): unknown[] =>
  messages.flatMap(({ parts }) =>
    parts.flatMap((part) =>
      part.type === "ui-resource" && "toolCallId" in part
        ? [part.toolCallId]
        : [],
    ),
  );

describe("a view called beside an approval", () => {
  test.each([{ approved: true }, { approved: false }])(
    "is shown and stored once the approval is answered: %p",
    async ({ approved }) => {
      const { ids, testDb } = fixture;
      const scopedDb = driverScopedDb(
        createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
      );
      const harness = createApprovalHarness({
        ids,
        model: installScriptedProvider({ testState }),
        safeDb: toSafeDbMock(scopedDb),
        scopedDb,
        testDb,
      });
      const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
      seededThreadIds.push(threadId);
      const client = await harness.openWebClient(threadId);
      try {
        harness.script(threadId, [
          {
            toolCalls: [
              {
                arguments: approvalToolArguments("NDA"),
                toolCallId: APPROVAL_CALL_ID,
                toolName: APPROVAL_TOOL_NAME,
              },
              {
                arguments: JSON.stringify({
                  data: {},
                  html: "<p>Deadlines</p>",
                  title: "Deadlines",
                }),
                toolCallId: VISUAL_CALL_ID,
                toolName: VISUAL_PREVIEW_TOOL_NAME,
              },
            ],
            type: "step",
          },
        ]);
        await client.sendUserMessage(
          Bun.randomUUIDv7(),
          "Delete the NDA and chart its deadlines",
        );
        await harness.expectSoundWebClient({ client, threadId });
        // The view waits with the approval.
        expect(cardsOf(client.messages())).toEqual([]);

        harness.script(threadId, [
          { finishReason: "stop", text: "Here they are.", type: "text" },
        ]);
        await client.approve(APPROVAL_CALL_ID, approved);
        await harness.expectSoundWebClient({ client, threadId });

        expect(cardsOf(client.messages())).toEqual([VISUAL_CALL_ID]);
        expect(cardsOf(await harness.readThreadMessages(threadId))).toEqual([
          VISUAL_CALL_ID,
        ]);
      } finally {
        client.dispose();
        await harness.close();
      }
    },
  );
});
