import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { CHAT_TURN_ON_COMPUTER } from "@stll/api-contract/organization-ai-availability";
import type { ComputerAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { OWNED_COMPLETION_KINDS } from "@stll/api-contract/owned-completion-kinds";
import { createTestState } from "@stll/test-state";

import type { SafeDb } from "@/api/db/safe-db-types";
import { env } from "@/api/env";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import type { OrgAIConfigStatus } from "@/api/lib/ai-config-loader-core";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";

import { createReadAIAvailability } from "./get";

const testState = createTestState({ file: import.meta.path, config: env });

type ReadContext = Parameters<
  ReturnType<typeof createReadAIAvailability>["handler"]
>[0];

const COMPUTER_READY = { status: "ready" } as const;

type InstanceProvider = "provisioned" | "absent";

const ORG_AI_CONFIG: OrgAIConfig = {
  providers: [{ apiKey: "test-openai-org-key", provider: "openai" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
};

const readAvailability = async (
  orgAIConfigStatus: OrgAIConfigStatus,
  instanceProvider: InstanceProvider,
  orgAIConfig: OrgAIConfig | null = null,
  identity?: {
    email: string;
    role: "member" | "owner";
  },
) => {
  testState.patchConfig({
    AI_PROVIDER: "openrouter",
    OPENROUTER_API_KEY: "test-openrouter-instance-key",
    REQUIRE_PERSONAL_AI_KEY: instanceProvider === "absent",
  });
  const result = await createReadAIAvailability(
    async () => await Promise.resolve(COMPUTER_READY),
  ).handler(
    createTestHandlerContext<ReadContext>({
      audit: NO_AUDIT,
      safeDb: NO_DB,
      scopedDb: NO_DB,
      orgAIConfig,
      orgAIConfigStatus,
      ...(identity === undefined
        ? {}
        : {
            memberRole: sessionMemberRole(identity.role),
            user: { email: identity.email },
          }),
    }),
  );
  if ("code" in result) {
    throw new Error(`Expected availability, got status ${result.code}`);
  }
  return result;
};

describe("AI availability on an instance with a provider", () => {
  test("reports AI available to an org the instance provider serves", async () => {
    const availability = await readAvailability(
      ORG_AI_CONFIG_STATUS.ok,
      "provisioned",
    );

    expect(availability.instanceProvisioned).toBe(true);
    expect(availability.available).toBe(true);
    expect(availability.unavailableReason).toBeNull();
  });

  test.each([
    ORG_AI_CONFIG_STATUS.ownKeyRequired,
    ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
    ORG_AI_CONFIG_STATUS.unreadable,
  ])(
    "reports AI unavailable when every AI call would refuse with %s",
    async (status) => {
      const availability = await readAvailability(status, "provisioned");

      expect(availability.instanceProvisioned).toBe(true);
      expect(availability.available).toBe(false);
    },
  );
});

describe("AI availability on an instance without a provider", () => {
  test("reports AI unavailable to an org with no key of its own", async () => {
    const availability = await readAvailability(
      ORG_AI_CONFIG_STATUS.ok,
      "absent",
    );

    expect(availability.instanceProvisioned).toBe(false);
    expect(availability.orgConfigured).toBe(false);
    expect(availability.available).toBe(false);
    expect(availability.unavailableReason).toBe("provider_not_configured");
    expect(availability.providerConfiguration).toBe("allowed");
  });

  test("requires organization-settings permission to configure a provider", async () => {
    const availability = await readAvailability(
      ORG_AI_CONFIG_STATUS.ok,
      "absent",
      null,
      { email: "member@example.test", role: "member" },
    );

    expect(availability.providerConfiguration).toBe("permission_required");
  });

  test("refuses provider configuration for the restricted review owner", async () => {
    testState.patchConfig({
      APP_REVIEW_ACCOUNT_EMAIL: "review@example.test",
      APP_REVIEW_ORGANIZATION_ID: "org_test",
    });
    const availability = await readAvailability(
      ORG_AI_CONFIG_STATUS.ok,
      "absent",
      null,
      { email: "review@example.test", role: "owner" },
    );

    expect(availability.providerConfiguration).toBe("account_restricted");
  });
});

describe("the member's computer beside the cloud", () => {
  test("a ready computer never makes a missing cloud model read as available", async () => {
    const availability = await readAvailability(
      ORG_AI_CONFIG_STATUS.ok,
      "absent",
    );

    expect(availability.available).toBe(false);
    expect(availability.unavailableReason).toBe("provider_not_configured");
    expect(availability.computer).toEqual(COMPUTER_READY);
    expect(availability.computerActionKinds).toEqual(OWNED_COMPLETION_KINDS);
  });
});

describe("a law suggestion the member's computer writes", () => {
  const COMPUTERS = {
    ready: { status: "ready" },
    needs_login: { status: "needs_login" },
    limited: { status: "limited", resetsAt: null },
    harness_unavailable: { status: "harness_unavailable" },
    offline: { status: "offline" },
    none: { status: "none" },
    organization_off: { status: "organization_off" },
    feature_off: { status: "feature_off" },
    not_permitted: { status: "not_permitted" },
    unreadable: { status: "unreadable" },
  } as const satisfies Record<
    ComputerAIAvailability["status"],
    ComputerAIAvailability
  >;
  const computers: ComputerAIAvailability[] = Object.values(COMPUTERS);
  type Situation = {
    computer: ComputerAIAvailability;
    lawSuggestions: "on" | "off";
    /** `NO_DB` fails the test as soon as anything is read. */
    safeDb: SafeDb | typeof NO_DB;
  };
  const readIn = async ({ computer, lawSuggestions, safeDb }: Situation) => {
    const result = await createReadAIAvailability(
      async () => await Promise.resolve(computer),
    ).handler(
      createTestHandlerContext<ReadContext>({
        audit: NO_AUDIT,
        safeDb,
        scopedDb: NO_DB,
        lawSuggestions,
      }),
    );
    return "code" in result
      ? panic(`Expected availability, got status ${result.code}`)
      : result;
  };

  test.each(computers)(
    "is not looked up where the organization has none, computer $status",
    async (computer) => {
      expect(
        await readIn({ computer, lawSuggestions: "off", safeDb: NO_DB }),
      ).not.toHaveProperty("lawSuggestionRun");
    },
  );

  test.each(
    computers.filter(({ status }) => CHAT_TURN_ON_COMPUTER[status] !== "taken"),
  )(
    "is not looked up for a computer that takes no work: $status",
    async (computer) => {
      expect(
        await readIn({ computer, lawSuggestions: "on", safeDb: NO_DB }),
      ).not.toHaveProperty("lawSuggestionRun");
    },
  );

  test("is left unsaid when it cannot be read, and the rest stands", async () => {
    const availability = await readIn({
      computer: COMPUTER_READY,
      lawSuggestions: "on",
      safeDb: async () =>
        await Promise.resolve(
          Result.err(new DatabaseError({ message: "run unavailable" })),
        ),
    });
    expect(availability).not.toHaveProperty("lawSuggestionRun");
    expect(availability.computer).toEqual(COMPUTER_READY);
  });
});

describe("AI availability to an org with its own key", () => {
  test("reports AI available without an instance provider", async () => {
    const availability = await readAvailability(
      ORG_AI_CONFIG_STATUS.ok,
      "absent",
      ORG_AI_CONFIG,
    );

    expect(availability.orgConfigured).toBe(true);
    expect(availability.available).toBe(true);
  });

  // An unreadable config reaches handlers as a null config, so a member
  // without a seat is the only refusal that coexists with the org's own key.
  test("reports AI unavailable to a member without a seat", async () => {
    const availability = await readAvailability(
      ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
      "provisioned",
      ORG_AI_CONFIG,
    );

    expect(availability.orgConfigured).toBe(true);
    expect(availability.available).toBe(false);
  });
});
