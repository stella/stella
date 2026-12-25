import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import "@/api/tests/setup-env";

import type {
  ChatLastRunOn,
  ChatLocalRunHarness,
  ChatLocalRunTarget,
  ChatPlaceChoice,
} from "@stll/api-contract/chat-run-target";
import type { DesktopRunnerHarnessReport } from "@stll/api-contract/desktop-runner";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import type { ComputerAccess } from "@/api/lib/ai-execution/action-place";
import {
  agentOnComputer,
  readNewChatStart,
} from "@/api/lib/chat/new-chat-start";
import type { AgentOnComputer } from "@/api/lib/chat/run-target";
import type { MemberRunner } from "@/api/lib/desktop-runner/store";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/** Signed in, with the harness's own default listed second. */
const ready = (
  id: ChatLocalRunHarness,
  approvalModes: ("ask" | "full_auto")[] = ["ask"],
): DesktopRunnerHarnessReport => ({
  id,
  state: "ready",
  version: "1.0.0",
  capabilities: [],
  approvalModes,
  models: [
    { id: `${id}-large`, label: "Large", reasoningEfforts: ["low", "high"] },
    {
      id: `${id}-small`,
      label: "Small",
      isDefault: true,
      reasoningEfforts: [],
    },
  ],
});
const signedOut = (id: ChatLocalRunHarness): DesktopRunnerHarnessReport => ({
  id,
  state: "needs_login",
  version: "1.0.0",
});

/** One computer; a list of them is most recently seen first, as they are read. */
const computer = (
  ...harnesses: DesktopRunnerHarnessReport[]
): MemberRunner => ({
  desktopId: Bun.randomUUIDv7(),
  appVersion: "1.0.0",
  connected: true,
  lastSeenAt: new Date(0),
  harnesses,
  linkedFolders: [],
  approvedFolderIds: [],
});
const away = (...harnesses: DesktopRunnerHarnessReport[]): MemberRunner => ({
  ...computer(...harnesses),
  connected: false,
});

const ORG_KEY = {
  providers: [{ provider: "openai", apiKey: "test-api-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
} satisfies OrgAIConfig;

const CLOUD = {
  usable: { orgAIConfig: ORG_KEY, status: ORG_AI_CONFIG_STATUS.ok },
  none: { orgAIConfig: null, status: ORG_AI_CONFIG_STATUS.ownKeyRequired },
} as const satisfies Record<
  string,
  { orgAIConfig: OrgAIConfig | null; status: OrgAIConfigStatus }
>;

type StartOptions = {
  cloud?: { orgAIConfig: OrgAIConfig | null; status: OrgAIConfigStatus };
  runners?: MemberRunner[] | "unreadable";
  lastChoice?: ChatLastRunOn | null;
  placeChoice?: ChatPlaceChoice;
  access?: ComputerAccess;
  seat?: Result<void, HandlerError>;
};

/** The start, and what was read on the way to it. */
const startOf = async ({
  cloud = CLOUD.none,
  runners = [],
  lastChoice = null,
  placeChoice = "offered",
  access = "allowed",
  seat = Result.ok(undefined),
}: StartOptions) => {
  const reads: string[] = [];
  const read = await readNewChatStart({
    // Its own read is of the stored choice alone; the rest goes through deps.
    safeDb: asTestRaw<SafeDb>(
      async () => await Promise.resolve(Result.ok(lastChoice)),
    ),
    owner: {
      userId: mintAuthProviderId<"user">(),
      organizationId: mintAuthProviderId<"organization">(),
    },
    settings: await createTestOrgAISettingsGetter({
      orgAIConfig: cloud.orgAIConfig,
      orgAIConfigStatus: cloud.status,
    })(),
    featureAccessSnapshot: undefined,
    placeChoice,
    placeDeps: () => ({
      control: {
        readMemberRunners: async () => {
          reads.push("computers");
          return await Promise.resolve(
            runners === "unreadable"
              ? Result.err(new DatabaseError({ message: "Down" }))
              : Result.ok(runners),
          );
        },
      },
      readAccess: async () => {
        reads.push("switches");
        return await Promise.resolve(access);
      },
      readSeat: async () => {
        reads.push("seat");
        return await Promise.resolve(seat);
      },
    }),
  });
  return { start: read.unwrap(), reads };
};

const on = (
  harness: ChatLocalRunHarness,
  {
    model = `${harness}-small`,
    reasoningEffort = null,
  }: Partial<Pick<ChatLocalRunTarget, "model" | "reasoningEffort">> = {},
) => ({
  kind: "local" as const,
  harness,
  model,
  approvals: "ask" as const,
  reasoningEffort,
});
const IN_CLOUD = { kind: "cloud", approvals: "ask" } as const;

const LAST_CLOUD: ChatLastRunOn = { kind: "cloud" };
const LAST_CLAUDE = {
  kind: "local",
  harness: "claude-code",
  model: "claude-code-large",
  reasoningEffort: "high",
} as const satisfies ChatLastRunOn;
const LAST_CLAUDE_TARGET = on("claude-code", {
  model: "claude-code-large",
  reasoningEffort: "high",
});
const BOTH = [computer(ready("codex"), ready("claude-code"))];

type StartCase = StartOptions & {
  name: string;
  runTarget: ReturnType<typeof on> | typeof IN_CLOUD;
  source: "last_choice" | "available";
};

describe("the agent a message was shown, with no model named", () => {
  const { approvals: _level, ...lastClaude } = LAST_CLAUDE_TARGET;
  const { approvals: _asks, ...codexDefault } = on("codex");
  const { approvals: _ask, ...claudeDefault } = on("claude-code");
  const found = (
    agent: Extract<AgentOnComputer, { type: "found" }>["agent"],
    approvalModes: readonly "ask"[] | null = ["ask"],
  ) => ({ type: "found" as const, agent, approvalModes });
  test.each<{
    name: string;
    options: Parameters<typeof agentOnComputer>[0];
    agent: AgentOnComputer;
  }>([
    {
      name: "runs the last choice of it",
      options: {
        harness: "claude-code",
        lastChoice: LAST_CLAUDE,
        runners: BOTH,
      },
      agent: found(lastClaude),
    },
    {
      name: "runs its default when another agent was chosen last",
      options: { harness: "codex", lastChoice: LAST_CLAUDE, runners: BOTH },
      agent: found(codexDefault),
    },
    {
      name: "runs its default when the chosen model is gone",
      options: {
        harness: "claude-code",
        lastChoice: { ...LAST_CLAUDE, model: "claude-code-gone" },
        runners: BOTH,
      },
      agent: found(claudeDefault),
    },
    {
      name: "is read from a computer that is away",
      options: {
        harness: "codex",
        lastChoice: null,
        runners: [computer(signedOut("codex")), away(ready("codex"))],
      },
      agent: found(codexDefault),
    },
    {
      name: "keeps the last choice while it is signed out",
      options: {
        harness: "claude-code",
        lastChoice: LAST_CLAUDE,
        runners: [computer(signedOut("claude-code"))],
      },
      agent: found(lastClaude, null),
    },
    {
      name: "is not known where no computer ever offered it",
      options: { harness: "codex", lastChoice: LAST_CLAUDE, runners: [] },
      agent: { type: "not-reported" },
    },
    {
      name: "is not ready where it is signed out and was never chosen",
      options: {
        harness: "codex",
        lastChoice: null,
        runners: [computer(signedOut("codex"))],
      },
      agent: { type: "not-ready", report: signedOut("codex") },
    },
  ])("$name", ({ agent, options }) => {
    expect(agentOnComputer(options)).toEqual(agent);
  });

  test("is read from the one computer it must run on", () => {
    const first = computer(ready("codex", ["ask"]));
    const second = computer(ready("codex", ["full_auto"]));
    const levelsOn = (desktopId?: string) => {
      const read = agentOnComputer({
        desktopId,
        harness: "codex",
        lastChoice: null,
        runners: [first, second],
      });
      return read.type === "found" ? read.approvalModes : read.type;
    };
    expect(levelsOn()).toEqual(["ask"]);
    expect(levelsOn(second.desktopId)).toEqual(["full_auto"]);
    expect(levelsOn(Bun.randomUUIDv7())).toBe("not-reported");
  });
});

describe("where a new chat starts", () => {
  test.each<StartCase>([
    {
      name: "no cloud model, computer ready",
      runners: BOTH,
      runTarget: on("codex"),
      source: "available",
    },
    {
      name: "both available, nothing chosen before",
      cloud: CLOUD.usable,
      runners: BOTH,
      runTarget: on("codex"),
      source: "available",
    },
    {
      name: "both available, the cloud chosen last",
      cloud: CLOUD.usable,
      runners: BOTH,
      lastChoice: LAST_CLOUD,
      runTarget: IN_CLOUD,
      source: "last_choice",
    },
    {
      name: "the cloud chosen last, with no model there now",
      runners: BOTH,
      lastChoice: LAST_CLOUD,
      runTarget: on("codex"),
      source: "available",
    },
    {
      name: "both available, a computer chosen last",
      cloud: CLOUD.usable,
      runners: BOTH,
      lastChoice: LAST_CLAUDE,
      runTarget: LAST_CLAUDE_TARGET,
      source: "last_choice",
    },
    {
      name: "a last choice whose effort is gone",
      runners: BOTH,
      lastChoice: { ...LAST_CLAUDE, model: "claude-code-small" },
      runTarget: on("claude-code"),
      source: "last_choice",
    },
    {
      name: "a last choice whose model is gone",
      runners: BOTH,
      lastChoice: { ...LAST_CLAUDE, model: "claude-code-gone" },
      runTarget: on("claude-code"),
      source: "available",
    },
    {
      name: "a last choice signed out, another agent ready",
      cloud: CLOUD.usable,
      runners: [computer(signedOut("claude-code"), ready("antigravity"))],
      lastChoice: LAST_CLAUDE,
      runTarget: on("antigravity"),
      source: "available",
    },
    {
      name: "a last choice on a computer that is away",
      cloud: CLOUD.usable,
      runners: [away(ready("claude-code"))],
      lastChoice: LAST_CLAUDE,
      runTarget: IN_CLOUD,
      source: "available",
    },
    {
      name: "no cloud model, computer away",
      runners: [away(ready("codex"))],
      runTarget: on("codex"),
      source: "available",
    },
    {
      name: "no cloud model, the last choice on a computer that is away",
      runners: [away(ready("codex"), ready("claude-code"))],
      lastChoice: LAST_CLAUDE,
      runTarget: LAST_CLAUDE_TARGET,
      source: "last_choice",
    },
    {
      name: "no cloud model, an agent signed out on a computer that is away",
      runners: [away(signedOut("codex"))],
      runTarget: IN_CLOUD,
      source: "available",
    },
    {
      name: "no choice of place offered, nothing chosen before",
      cloud: CLOUD.usable,
      placeChoice: "none",
      runners: BOTH,
      runTarget: IN_CLOUD,
      source: "available",
    },
    {
      name: "no choice of place offered, a computer chosen last",
      cloud: CLOUD.usable,
      placeChoice: "none",
      runners: BOTH,
      lastChoice: LAST_CLAUDE,
      runTarget: LAST_CLAUDE_TARGET,
      source: "last_choice",
    },
    {
      name: "no choice of place offered, no cloud model",
      placeChoice: "none",
      runners: BOTH,
      runTarget: on("codex"),
      source: "available",
    },
    {
      name: "one computer away, another ready",
      runners: [away(ready("codex")), computer(ready("claude-code"))],
      runTarget: on("claude-code"),
      source: "available",
    },
    {
      name: "an agent that cannot ask before it acts",
      cloud: CLOUD.usable,
      runners: [computer(ready("codex", ["full_auto"]))],
      runTarget: IN_CLOUD,
      source: "available",
    },
    {
      name: "the organization's switch off",
      access: "organization_off",
      runners: BOTH,
      lastChoice: LAST_CLAUDE,
      runTarget: IN_CLOUD,
      source: "available",
    },
    {
      name: "the member's own switch off",
      access: "feature_off",
      runners: BOTH,
      runTarget: IN_CLOUD,
      source: "available",
    },
    {
      name: "computers that cannot be read",
      cloud: CLOUD.usable,
      runners: "unreadable",
      runTarget: IN_CLOUD,
      source: "available",
    },
    {
      name: "nothing anywhere",
      runTarget: IN_CLOUD,
      source: "available",
    },
  ])("$name", async ({ name: _, runTarget, source, ...options }) => {
    expect((await startOf(options)).start).toEqual({
      runTarget,
      runTargetSource: source,
      lastRunOn: options.lastChoice ?? null,
    });
  });

  test("a last choice that cannot be read is a failure, not a start", async () => {
    const failure = new DatabaseError({ message: "Down" });
    const read = await readNewChatStart({
      safeDb: asTestRaw<SafeDb>(
        async () => await Promise.resolve(Result.err(failure)),
      ),
      owner: {
        userId: mintAuthProviderId<"user">(),
        organizationId: mintAuthProviderId<"organization">(),
      },
      settings: await createTestOrgAISettingsGetter({
        orgAIConfig: CLOUD.usable.orgAIConfig,
        orgAIConfigStatus: CLOUD.usable.status,
      })(),
      featureAccessSnapshot: undefined,
      placeChoice: "offered",
    });
    expect(read).toEqual(Result.err(failure));
  });

  test("reads no computer for a chosen cloud, a switch that is off or a member without a seat", async () => {
    expect(
      await startOf({
        cloud: CLOUD.usable,
        lastChoice: LAST_CLOUD,
        runners: BOTH,
      }),
    ).toMatchObject({ reads: [] });
    expect(
      await startOf({ access: "organization_off", runners: BOTH }),
    ).toMatchObject({
      reads: ["switches"],
    });
    expect(
      await startOf({
        cloud: {
          orgAIConfig: null,
          status: ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
        },
        lastChoice: LAST_CLAUDE,
        runners: BOTH,
      }),
    ).toMatchObject({ start: { runTarget: IN_CLOUD }, reads: [] });
  });

  test("settings that cannot be read leave the seat to be read by itself", async () => {
    const cloud = {
      orgAIConfig: null,
      status: ORG_AI_CONFIG_STATUS.unreadable,
    };
    expect(await startOf({ cloud, runners: BOTH })).toMatchObject({
      start: { runTarget: on("codex") },
      reads: ["seat", "switches", "computers"],
    });
    const seat = Result.err(
      new HandlerError({ status: 403, message: "No seat" }),
    );
    expect(await startOf({ cloud, runners: BOTH, seat })).toMatchObject({
      start: { runTarget: IN_CLOUD },
      reads: ["seat"],
    });
  });
});
