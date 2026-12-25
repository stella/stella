import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { AI_FAILURE_CODES, CHAT_INPUT_REFUSAL_CODE } from "@stll/api-contract";
import { SKILL_FROM_CHAT_REFUSAL_CODE } from "@stll/api-contract/agent-skills";
import type {
  ChatConsultRequest,
  ChatLocalConsultRequest,
} from "@stll/api-contract/chat-consult";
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
import { historyForResponse } from "@/api/handlers/chat/send-message-compaction";
import {
  type ChatTurnPlace,
  computerSideModels,
  decideChatTurnPlace,
} from "@/api/handlers/chat/turn-place";
import type { ChatMessage } from "@/api/handlers/chat/types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import {
  AI_CONFIG_UNREADABLE_ERROR_CODE,
  AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
} from "@/api/lib/ai-config-response";
import { readCloudSide } from "@/api/lib/ai-execution/action-place";
import { createSafeId } from "@/api/lib/branded-types";
import { HISTORY_TRIMMED_NOTICE } from "@/api/lib/chat/context-notice";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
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
const LOCAL_CONSULT: ChatLocalConsultRequest = {
  workers: [
    { kind: "local", harness: "claude-code", modelId: "claude-sonnet-4-6" },
    { kind: "local", harness: "codex", modelId: "gpt-5.4" },
  ],
};

type DecideOptions = {
  status: OrgAIConfigStatus;
  orgAIConfig?: OrgAIConfig | null;
  runTarget: ChatRunTarget;
  consult?: ChatConsultRequest;
  runMode?: ChatRunMode;
  /** Whether the member still belongs to the organization. */
  member?: boolean;
};

/** The decision's outcome: the place, or the refusal a client is answered. */
const decide = async ({
  status,
  orgAIConfig,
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
      orgAIConfig,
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
      sideModels: SKILL_FROM_CHAT_REFUSAL_CODE.localRunThread,
    });
    expect(
      await decide({
        status,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        consult: LOCAL_CONSULT,
      }),
    ).toEqual({
      place: "local_consult",
      sideModels: SKILL_FROM_CHAT_REFUSAL_CODE.localRunThread,
    });
    expect(await decide({ status, runTarget: CHAT_CLOUD_RUN_TARGET })).toEqual({
      refused,
    });
  });

  test("a model the organization may use is still none beside a turn on a computer", async () => {
    const { ok } = ORG_AI_CONFIG_STATUS;
    const orgAIConfig: OrgAIConfig = {
      providers: [{ provider: "openai", apiKey: "test-key" }],
      overrideModels: { chat: { provider: "openai", modelId: "gpt-5.4" } },
      decision: null,
    };
    expect(
      readCloudSide({
        dataClass: "customer",
        orgAIConfig,
        orgAIConfigStatus: ok,
        task: "chat",
      }).type,
    ).toBe("usable");
    expect(
      await decide({ status: ok, orgAIConfig, runTarget: ON_COMPUTER }),
    ).toEqual({
      place: "computer",
      sideModels: SKILL_FROM_CHAT_REFUSAL_CODE.localRunThread,
    });
    expect(
      await decide({
        status: ok,
        orgAIConfig,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        consult: LOCAL_CONSULT,
      }),
    ).toEqual({
      place: "local_consult",
      sideModels: SKILL_FROM_CHAT_REFUSAL_CODE.localRunThread,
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

describe("the history a turn on a computer starts from", () => {
  const message = (index: number, content: string): ChatMessage => ({
    id: createSafeId<"chatMessage">(),
    role: index % 2 === 0 ? "user" : "assistant",
    parts: [{ type: "text", content }],
  });
  const PLACES: ChatTurnPlace[] = [
    {
      type: "computer",
      sideModels: computerSideModels(ORG_AI_CONFIG_STATUS.ok),
    },
    {
      type: "local_consult",
      consult: LOCAL_CONSULT,
      sideModels: computerSideModels(ORG_AI_CONFIG_STATUS.ok),
    },
  ];
  const historyOf = async (place: ChatTurnPlace, messages: ChatMessage[]) =>
    await historyForResponse({
      body: {},
      compact: async () => panic("No model summarizes for a computer"),
      input: asTestRaw<Parameters<typeof historyForResponse>[0]["input"]>({
        messages,
        threadId,
      }),
      place,
    });

  test("is the whole of a short one, without a notice", async () => {
    const messages = [message(0, "Who repairs the roof?")];
    for (const place of PLACES) {
      expect(await historyOf(place, messages)).toEqual({
        messages,
        notice: null,
      });
    }
  });

  test("is the newest part of a long one, never a summary", async () => {
    const messages = Array.from({ length: 9 }, (_, index) =>
      message(
        index,
        "The tenant keeps the premises in good repair. ".repeat(2000),
      ),
    );
    for (const place of PLACES) {
      const history = await historyOf(place, messages);
      expect(history.notice).toEqual(HISTORY_TRIMMED_NOTICE);
      expect(history.messages.length).toBeGreaterThan(0);
      expect(history.messages.length).toBeLessThan(messages.length);
      expect(history.messages).toEqual(
        messages.slice(-history.messages.length),
      );
    }
  });
});
