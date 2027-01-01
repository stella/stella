import { afterAll } from "bun:test";
import { inArray } from "drizzle-orm";
import path from "node:path";

import type { TanStackAIProvider } from "@stll/ai-catalog";
import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { isRecord } from "@/api/lib/type-guards";
import type { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { createChatHarnessProfile } from "@/api/tests/helpers/chat-harness-profile";
import {
  cassetteForModel,
  reasoningModelOf,
} from "@/api/tests/helpers/provider-request-matrix";
import {
  cassetteFor,
  loadProviderWireCassettes,
} from "@/api/tests/helpers/provider-wire-cassette";
import type {
  ProviderWireCassette,
  ProviderWireExchange,
} from "@/api/tests/helpers/provider-wire-cassette";
import { registerProviderWireReplay } from "@/api/tests/helpers/provider-wire-replay";
import type { ProviderWireReplay } from "@/api/tests/helpers/provider-wire-replay";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { chatModelOf } from "@/api/tests/helpers/turn-outcome-matrix";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { withQueryLogger } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/** Whether each recorded send answers its call through the interrupt the
 *  page loaded (`resume`), rather than through the stored message alone. */
export const answersInterrupt = (
  exchanges: ReturnType<
    ReturnType<typeof createApprovalHarness>["recordThread"]
  >,
): boolean[] =>
  exchanges.map(
    ({ request }) => isRecord(request) && request["resume"] !== undefined,
  );

type WireReplayedChatFixture = {
  ids: TestIds;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  testDb: TestDatabase;
};

type RegisterWireReplayedChatOptions = {
  /** The test file, which calls this once at module scope. */
  file: string;
  onFixture: (fixture: WireReplayedChatFixture) => void;
  onReplay: (replay: ProviderWireReplay) => void;
  /** Deletes what the file seeded besides its threads. */
  cleanUp?: () => Promise<void>;
};

/** The chats whose turns a provider's real adapter answers off the wire. */
export const registerWireReplayedChat = ({
  file,
  onFixture,
  onReplay,
  cleanUp,
}: RegisterWireReplayedChatOptions) => {
  const testState = createTestState({ file, config: env });
  const cassettes = loadProviderWireCassettes();
  const profile = createChatHarnessProfile(path.basename(file));
  let testDb: TestDatabase;
  let fixtureRequested = false;
  const seededThreadIds: SafeId<"chatThread">[] = [];

  registerProviderWireReplay({
    onInstall: onReplay,
    options: () => ({ profile }),
  });

  testState.beforeAll(
    async () =>
      await profile.measure("fixture", async () => {
        // The fixture counts a user from the call on, even if it then fails.
        fixtureRequested = true;
        const fixture = await getRlsFixture();
        testDb = withQueryLogger(fixture.testDb, profile.logger);
        const { ids } = fixture;
        const scopedDb = driverScopedDb(
          createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
        );
        onFixture({ ids, safeDb: toSafeDbMock(scopedDb), scopedDb, testDb });

        testState.setConfig("USE_MOCK_AI", false);

        testState.setEnv(
          "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
          "https://bedrock-runtime.us-east-1.amazonaws.com.cassette.invalid",
        );
      }),
  );

  afterAll(async () => {
    try {
      await profile.measure("close", async () => {
        try {
          if (seededThreadIds.length > 0) {
            await testDb
              .delete(chatThreads)
              .where(inArray(chatThreads.id, seededThreadIds));
          }
        } finally {
          try {
            await cleanUp?.();
          } finally {
            if (fixtureRequested) {
              await releaseRlsFixture();
            }
          }
        }
      });
    } finally {
      profile.report();
    }
  });

  const newThreadId = (): SafeId<"chatThread"> => {
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(threadId);
    return threadId;
  };

  /** The provider's other model: the side calls', or the fallback's. */
  const otherModelOf = (provider: TanStackAIProvider): string =>
    reasoningModelOf(provider, chatModelOf(cassettes, provider));

  /**
   * The organization a turn runs in. With `fallback`, its reasoning model
   * differs from its chat model, so an empty answer runs the fallback there;
   * otherwise the two are one model and no fallback runs. Side calls (the
   * title) go to whichever model the chat turn does not use first.
   */
  const orgConfigOf = (
    provider: TanStackAIProvider,
    { fallback }: { fallback: boolean },
  ): OrgAIConfig => {
    const chat = { provider, modelId: chatModelOf(cassettes, provider) };
    const other = { provider, modelId: otherModelOf(provider) };
    return {
      providers: [{ provider, apiKey: "cassette-replay-no-credentials" }],
      overrideModels: fallback
        ? { chat, fast: chat, pdf: chat, reasoning: other }
        : { chat, fast: other, pdf: other, reasoning: chat },
      decision: null,
    };
  };

  /** `exchanges` served as `provider`'s answers under `model`. */
  const answersFor = (
    provider: TanStackAIProvider,
    exchanges: readonly ProviderWireExchange[],
    model: string,
  ): ProviderWireCassette =>
    cassetteForModel(
      {
        ...cassetteFor(cassettes, provider, "text"),
        exchanges: [...exchanges],
      },
      model,
    );

  return {
    answersFor,
    cassettes,
    newThreadId,
    orgConfigOf,
    otherModelOf,
    profile,
    testState,
  };
};
