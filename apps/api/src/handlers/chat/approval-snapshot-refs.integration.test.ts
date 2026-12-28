import { afterAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { UPDATE_ENTITY_FIELDS_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CHAT_WORKSPACE_REF_PREFIX } from "@/api/lib/chat/ref-registry";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

// A run that pauses on an approval ends with a MESSAGES_SNAPSHOT whose
// response carries UI parts, and the page takes those parts in place of the
// events streamed before them. The approval card and the answer's links must
// still name the matter the stored call names, never the model's ref.

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  safeDb = toSafeDbMock(scopedDb);
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const UPDATE_CALL_ID = "call-update";
// The home matter is the first matter a matter chat's registry mints.
const MATTER_REF = "mat_1";
const UPDATE_INPUT = {
  matterRef: MATTER_REF,
  entityRef: "ent_1",
  propertyRef: "prop_1",
  expectedFieldId: null,
  value: "Signed",
};
const ANSWER_TEXT = `Updating [the matter](${CHAT_WORKSPACE_REF_PREFIX}${MATTER_REF}).`;

/** How an adapter ends the call: some send the parsed input on END, others
 *  only stream the arguments. */
const END_SHAPES = {
  argumentsOnly: { input: undefined },
  parsedInput: { input: UPDATE_INPUT },
} as const;

describe("an approval card in a run paused by a snapshot", () => {
  test.each(Object.entries(END_SHAPES))(
    "names the matter the stored call names, when END carries %s",
    async (_shape, { input }) => {
      const harness = createApprovalHarness({
        model: installScriptedProvider({ testState }),
        ids,
        safeDb,
        scopedDb,
        testDb,
        workspaceId: ids.wsA1,
      });
      const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
      seededThreadIds.push(threadId);
      const client = await harness.openWebClient(threadId);
      try {
        harness.script(threadId, [
          {
            type: "step",
            text: ANSWER_TEXT,
            toolCalls: [
              {
                arguments: JSON.stringify(UPDATE_INPUT),
                ...(input === undefined ? {} : { input }),
                toolCallId: UPDATE_CALL_ID,
                toolName: UPDATE_ENTITY_FIELDS_TOOL_NAME,
              },
            ],
          },
        ]);
        await client.sendUserMessage(Bun.randomUUIDv7(), "Mark it signed");
        await client.settle();

        const stored = (await harness.readThreadMessages(threadId))
          .flatMap(({ parts }) => parts)
          .find(
            (part) => part.type === "tool-call" && part.id === UPDATE_CALL_ID,
          );
        // The fixture reaches the fault: the stored call names the home
        // matter by id, where the model wrote its ref.
        expect(stored).toMatchObject({ input: { matterRef: ids.wsA1 } });

        expect(client.cards()).toMatchObject([{ toolCallId: UPDATE_CALL_ID }]);
        const live = client.messages().flatMap(({ parts }) => parts);
        const card = live.find(
          (part) => part.type === "tool-call" && part.id === UPDATE_CALL_ID,
        );
        expect(card).toMatchObject({
          input: { ...UPDATE_INPUT, matterRef: ids.wsA1 },
          state: "approval-requested",
        });
        // The model's matter ref reaches the page in neither the call nor
        // the text.
        expect(JSON.stringify(live)).not.toContain(MATTER_REF);

        const reply = "Update checked.";
        harness.script(threadId, [
          { type: "text", text: reply, finishReason: "stop" },
        ]);
        await client.approve(UPDATE_CALL_ID, true);
        await client.settle();
        const resumed = client.messages().flatMap(({ parts }) => parts);
        const persisted = (await harness.readThreadMessages(threadId)).flatMap(
          ({ parts }) => parts,
        );
        const reloaded = (await harness.reloadView(threadId)).flatMap(
          ({ parts }) => parts,
        );
        for (const parts of [resumed, persisted, reloaded]) {
          const call = parts.find(
            (part) => part.type === "tool-call" && part.id === UPDATE_CALL_ID,
          );
          expect(call).toMatchObject({
            input: { ...UPDATE_INPUT, matterRef: ids.wsA1 },
            approval: { approved: true },
          });
          expect(parts).toContainEqual(
            expect.objectContaining({ type: "text", content: reply }),
          );
        }
      } finally {
        client.dispose();
        await harness.close();
      }
    },
  );
});
