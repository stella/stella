import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";

import { AI_FAILURE_CODES, CHAT_INPUT_REFUSAL_CODE } from "@stll/api-contract";
import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";
import {
  CHAT_CLOUD_RUN_TARGET,
  chatCloudRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { createTestState } from "@stll/test-state";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { env } from "@/api/env";
import {
  CHAT_RUN_MODE,
  type ChatRunMode,
} from "@/api/handlers/chat/chat-schema";
import { CONSULT_LOCAL_TARGET_CONFLICT } from "@/api/handlers/chat/multi-model-consult";
import { markChatCompactionDue } from "@/api/handlers/chat/send-message-compaction";
import {
  type ChatSideModels,
  decideChatTurnPlace,
} from "@/api/handlers/chat/turn-place";
import type { ChatMessage } from "@/api/handlers/chat/types";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import {
  AI_CONFIG_UNREADABLE_ERROR_CODE,
  AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
  ownAIKeyRequiredError,
} from "@/api/lib/ai-config-response";
import { createSafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const testState = createTestState({ file: import.meta.path, config: env });

const organizationId = mintAuthProviderId<"organization">();
const userId = mintAuthProviderId<"user">();
const threadId = createSafeId<"chatThread">();

const ON_COMPUTER: ChatRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};
const LOCAL_CONSULT: ChatConsultRequest = {
  workers: [
    { kind: "local", harness: "claude-code", modelId: "claude-sonnet-4-6" },
    { kind: "local", harness: "codex", modelId: "gpt-5.4" },
  ],
};

type DecideOptions = {
  status: Exclude<OrgAIConfigStatus, typeof ORG_AI_CONFIG_STATUS.ok>;
  runTarget: ChatRunTarget;
  consult?: ChatConsultRequest;
  runMode?: ChatRunMode;
  /** Whether the member still belongs to the organization. */
  member?: boolean;
};

/** The decision's outcome: the place, or the refusal a client is answered. */
const decide = async ({
  status,
  runTarget,
  consult,
  runMode,
  member = true,
}: DecideOptions) => {
  testState.setConfig("FEATURE_ORG_ACCESS_STATE", false);
  const memberRows = member ? [{ id: "member" }] : [];
  const { safeDb } = createScopedDbMock({
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => memberRows }) }),
    }),
  });
  const decided = await decideChatTurnPlace({
    consult,
    devModelId: undefined,
    getOrgAISettings: createTestOrgAISettingsGetter({
      orgAIConfigStatus: status,
    }),
    organizationId,
    runMode,
    runTarget,
    safeDb,
    thread: { chatModel: null, chatReasoningEffort: null },
    userId,
  });
  if (Result.isError(decided)) {
    const { error } = decided;
    return "status" in error
      ? { refused: { status: error.status, code: error.code } }
      : panic("The decision failed on a database read");
  }
  const { type, sideModels } = decided.value;
  return {
    place: type,
    sideModels:
      sideModels.type === "unavailable"
        ? sideModels.reason.code
        : sideModels.type,
  };
};

const OWN_KEY_REFUSAL = {
  status: 403,
  code: AI_FAILURE_CODES.own_key_required,
} as const;
const UNREADABLE_REFUSAL = {
  status: 503,
  code: AI_CONFIG_UNREADABLE_ERROR_CODE,
} as const;
const SEAT_REFUSAL = {
  status: 403,
  code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
} as const;

describe("where a turn is answered without a model of stella's", () => {
  test.each([
    { status: ORG_AI_CONFIG_STATUS.ownKeyRequired, refused: OWN_KEY_REFUSAL },
    { status: ORG_AI_CONFIG_STATUS.unreadable, refused: UNREADABLE_REFUSAL },
  ])("$status: a computer answers, the cloud refuses", async (row) => {
    const { status, refused } = row;
    expect(await decide({ status, runTarget: ON_COMPUTER })).toEqual({
      place: "computer",
      sideModels: refused.code,
    });
    expect(
      await decide({
        status,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        consult: LOCAL_CONSULT,
      }),
    ).toEqual({ place: "local_consult", sideModels: refused.code });
    expect(await decide({ status, runTarget: CHAT_CLOUD_RUN_TARGET })).toEqual({
      refused,
    });
  });

  test("a member without a seat runs no turn anywhere", async () => {
    const { memberAssignmentRequired, unreadable } = ORG_AI_CONFIG_STATUS;
    const places = [
      { runTarget: ON_COMPUTER },
      { runTarget: CHAT_CLOUD_RUN_TARGET, consult: LOCAL_CONSULT },
      { runTarget: CHAT_CLOUD_RUN_TARGET },
    ];
    for (const place of places) {
      // db-await-in-loop: each place is decided by itself
      expect(
        await decide({ status: memberAssignmentRequired, ...place }),
      ).toEqual({ refused: SEAT_REFUSAL });
      // Settings that cannot be read do not stand in for the seat; they are
      // what the cloud refuses first.
      expect(
        await decide({ status: unreadable, member: false, ...place }),
      ).toEqual({
        refused:
          place.runTarget === ON_COMPUTER || "consult" in place
            ? SEAT_REFUSAL
            : UNREADABLE_REFUSAL,
      });
    }
  });

  test("a seat that cannot be read admits nobody", async () => {
    const safeDb: SafeDb = async <T>() =>
      await Promise.resolve(
        Result.err<T, SafeDbError>(new DatabaseError({ message: "Down" })),
      );
    const decided = await decideChatTurnPlace({
      consult: undefined,
      devModelId: undefined,
      getOrgAISettings: createTestOrgAISettingsGetter({
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable,
      }),
      organizationId,
      runMode: undefined,
      runTarget: ON_COMPUTER,
      safeDb,
      thread: { chatModel: null, chatReasoningEffort: null },
      userId,
    });
    expect(Result.isError(decided) ? decided.error : null).toMatchObject(
      UNREADABLE_REFUSAL,
    );
  });

  test("an agent turn is stella's, whoever its consult names", async () => {
    expect(
      await decide({
        status: ORG_AI_CONFIG_STATUS.ownKeyRequired,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        consult: LOCAL_CONSULT,
        runMode: CHAT_RUN_MODE.agent,
      }),
    ).toEqual({ refused: OWN_KEY_REFUSAL });
  });

  test.each([undefined, LOCAL_CONSULT])(
    "an agent turn at Plan is refused before anything is read (consult %#)",
    async (consult) => {
      const { safeDb } = createScopedDbMock({});
      const decided = await decideChatTurnPlace({
        consult,
        devModelId: undefined,
        getOrgAISettings: async () => panic("The settings do not matter here"),
        organizationId,
        runMode: CHAT_RUN_MODE.agent,
        runTarget: chatCloudRunTarget("plan"),
        safeDb,
        thread: { chatModel: null, chatReasoningEffort: null },
        userId,
      });
      expect(Result.isError(decided) ? decided.error : null).toMatchObject({
        status: 422,
        code: CHAT_INPUT_REFUSAL_CODE.agentRunAtPlan,
      });
    },
  );

  test("a consult on a computer's thread is refused before anything is stored", async () => {
    const { safeDb } = createScopedDbMock({});
    const decided = await decideChatTurnPlace({
      consult: LOCAL_CONSULT,
      devModelId: undefined,
      getOrgAISettings: async () => panic("The settings do not matter here"),
      organizationId,
      runMode: undefined,
      runTarget: ON_COMPUTER,
      safeDb,
      thread: { chatModel: null, chatReasoningEffort: null },
      userId,
    });
    expect(Result.isError(decided) ? decided.error : null).toMatchObject(
      CONSULT_LOCAL_TARGET_CONFLICT,
    );
  });
});

describe("the work beside a turn no model may do", () => {
  const sideModels: ChatSideModels = {
    type: "unavailable",
    reason: ownAIKeyRequiredError(),
    orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ownKeyRequired,
  };
  const message = (index: number): ChatMessage => ({
    id: createSafeId<"chatMessage">(),
    role: index % 2 === 0 ? "user" : "assistant",
    parts: [{ type: "text", content: "Clause 7 caps the deposit." }],
  });

  test("leaves a thread over the trigger off the summarizer's queue, with the reason", async () => {
    const info = spyOn(logger, "info").mockImplementation(() => undefined);
    try {
      await markChatCompactionDue({
        messages: Array.from(
          { length: LIMITS.chatSendHistoryWindowMax },
          (_, index) => message(index),
        ),
        modelTier: MANAGED_MODEL_TIER.standard,
        organizationId,
        safeDb: async () => panic("Nothing is marked"),
        sideModels,
        threadId,
      });
      expect(info.mock.calls).toEqual([
        [
          "chat.side_work.skipped",
          {
            "chat.side_work": "compaction-mark",
            "error.code": AI_FAILURE_CODES.own_key_required,
            threadId,
          },
        ],
      ]);
    } finally {
      info.mockRestore();
    }
  });
});
