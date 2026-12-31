import { EventType, type ModelMessage } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { describe, expect, expectTypeOf, test } from "bun:test";
import * as v from "valibot";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";
import { chatLocalRunRequestAnswerSchema } from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOCAL_RUN_APPROVAL_CEILINGS,
  CHAT_LOCAL_RUN_DEFAULT_MAX_APPROVALS,
  CHAT_LOCAL_RUN_REFUSAL,
  chatCloudRunTarget,
  type ChatLocalRunApprovalCeiling,
  chatRunPlaceOf,
  type ChatRunTarget,
  chatRunTargetSchema,
  isApprovalModeWithin,
  localRunWebSearch,
  sameChatRunTarget,
  threadRunTargetToStore,
} from "@stll/api-contract/chat-run-target";
import { CHAT_RUN_MODE } from "@stll/api-contract/chat-turn-request";
import { DEFAULT_DESKTOP_AI_ACTION_POLICY } from "@stll/api-contract/desktop-ai-actions";
import {
  DESKTOP_RUNNER_APPROVAL_DECISIONS,
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_FEATURE_ID,
  DESKTOP_RUNNER_REASONING_EFFORTS,
  type DesktopRunnerApprovalMode,
  MAX_RUN_MESSAGES,
} from "@stll/api-contract/desktop-runner";
import type { LocalRunNetworkPolicy } from "@stll/api-contract/local-run-network";

import type { SafeDbError } from "@/api/db/safe-db-types";
import {
  resolveChatLocalRun,
  type ResolveChatLocalRunOptions,
} from "@/api/handlers/chat/local-run-plan";
import { LOCAL_RUN_WEB_SEARCH } from "@/api/handlers/chat/local-run-web-search-prompt";
import type { ServerStartedChatTurn } from "@/api/lib/auth/member-caller";
import { toSafeId } from "@/api/lib/branded-types";
import {
  type AgentOnComputer,
  chatRunTargetOf,
  NO_STORED_CHAT_RUN_TARGET,
  queuedTurnRunTarget,
  storedChatRunTarget,
  turnRunTarget,
} from "@/api/lib/chat/run-target";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import {
  type DesktopRunnerControl,
  fitsRunStartWireFrame,
  type PickedDesktop,
  type StartLocalRunInput,
  type StartLocalRunOutcome,
} from "@/api/lib/desktop-runner/control";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
import type { ChatRunSession } from "@/api/lib/desktop-runner/store";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";
import { unqueuedSteers } from "@/api/tests/helpers/steered-queue";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const ORGANIZATION_ID = toSafeId<"organization">(
  "00000000-0000-4000-8000-000000000001",
);
const USER_ID = toSafeId<"user">("00000000-0000-4000-8000-000000000002");
const THREAD_ID = toSafeId<"chatThread">(Bun.randomUUIDv7());
const MODEL = "gpt-5-codex";
const LOCAL: ChatRunTarget = {
  kind: "local",
  harness: "codex",
  model: MODEL,
  approvals: "ask",
  reasoningEffort: null,
};

const snapshotWith = (granted: boolean) =>
  createFeatureAccessSnapshot({
    organizationId: ORGANIZATION_ID,
    userId: USER_ID,
    decisions: new Map([
      [
        DESKTOP_RUNNER_FEATURE_ID,
        decideFeatureAccess({
          registry: FEATURE_REGISTRY,
          featureId: DESKTOP_RUNNER_FEATURE_ID,
          organizationId: ORGANIZATION_ID,
          userId: USER_ID,
          membership: true,
          user: { email: "member@example.test", emailVerified: true },
          enrolments: granted
            ? [
                {
                  featureId: DESKTOP_RUNNER_FEATURE_ID,
                  organizationId: ORGANIZATION_ID,
                  userId: USER_ID,
                },
              ]
            : [],
          grants: granted
            ? {
                [DESKTOP_RUNNER_FEATURE_ID]: [
                  { type: "organization", organizationId: ORGANIZATION_ID },
                ],
              }
            : {},
        }),
      ],
    ]),
  });

/**
 * A control that picks `picked` and answers a run's insert with `inserted`,
 * recording what each was asked.
 */
const FRESH_SESSION = { type: "fresh" } as const satisfies ChatRunSession;

const startingControl = (
  picked: PickedDesktop,
  inserted: StartLocalRunOutcome,
  session: ChatRunSession = FRESH_SESSION,
) => {
  const picks: unknown[] = [];
  const starts: StartLocalRunInput[] = [];
  const control = asTestRaw<DesktopRunnerControl>({
    pickDesktop: async (options: unknown) => {
      picks.push(options);
      return await Promise.resolve(Result.ok(picked));
    },
    readChatRunSession: async () => await Promise.resolve(Result.ok(session)),
    startRun: async (input: StartLocalRunInput) => {
      starts.push(input);
      return await Promise.resolve(Result.ok(inserted));
    },
    readRun: async () =>
      await Promise.resolve(
        Result.ok({
          runId: inserted.type === "assigned" ? inserted.runId : "run-1",
          state: "finished",
          finishReason: "completed",
          lostReason: null,
          rejectedReason: null,
          errorMessage: null,
          desktopId: READY.desktopId,
          harness: "codex",
          model: MODEL,
        }),
      ),
    readEvents: async () =>
      await Promise.resolve(Result.ok({ items: [], nextAfterSeq: null })),
    readChatTurnSteering: async () =>
      await Promise.resolve(Result.ok("none" as const)),
    recordChatReadSeq: async () => await Promise.resolve(Result.ok(undefined)),
  });
  return { control, picks, starts };
};

const READY: Extract<PickedDesktop, { type: "available" }> = {
  type: "available",
  desktopId: Bun.randomUUIDv7(),
  harness: {
    id: "codex",
    state: "ready",
    version: "0.50.0",
    capabilities: ["approvals", "interrupt"],
    // A harness that offers only Ask.
    approvalModes: ["ask"],
    models: [
      { id: MODEL, label: "GPT-5 Codex", reasoningEfforts: ["low", "high"] },
    ],
  },
  linkedFolders: [],
  approvedFolderIds: [],
  agentPermissionTypes: [],
};

/** The insert's answer the cases below never reach, or reach to end the turn. */
const TOO_LARGE = { type: "too_large" } as const satisfies StartLocalRunOutcome;

const resolve = async ({
  runTarget,
  picked = READY,
  inserted = TOO_LARGE,
  session = { type: "fresh" },
  granted = true,
  agentSandboxRequested = false,
  resumesPausedRun = false,
  readApprovalCeiling = async () =>
    await Promise.resolve(Result.ok(CHAT_LOCAL_RUN_DEFAULT_MAX_APPROVALS)),
  readDesktopAIActionPolicy = async () =>
    await Promise.resolve(Result.ok(DEFAULT_DESKTOP_AI_ACTION_POLICY)),
  readBrowserSiteGrants = async () => await Promise.resolve(Result.ok([])),
  readAgentPermissions = async () => await Promise.resolve(Result.ok([])),
  readNetworkPolicy = async () =>
    await Promise.resolve(Result.ok({ mode: "open" } as const)),
  readLocalRunSettings,
}: {
  /** The send's target; a local one unless the case says otherwise. */
  runTarget?: ChatRunTarget | "none";
  picked?: PickedDesktop;
  inserted?: StartLocalRunOutcome;
  session?: ChatRunSession;
  granted?: boolean;
  agentSandboxRequested?: boolean;
  resumesPausedRun?: boolean;
  readApprovalCeiling?: () => Promise<
    Result<ChatLocalRunApprovalCeiling, SafeDbError>
  >;
  readDesktopAIActionPolicy?: () => Promise<
    Result<typeof DEFAULT_DESKTOP_AI_ACTION_POLICY | "off", SafeDbError>
  >;
  readBrowserSiteGrants?: ResolveChatLocalRunOptions["readBrowserSiteGrants"];
  readAgentPermissions?: ResolveChatLocalRunOptions["readAgentPermissions"];
  readNetworkPolicy?: () => Promise<Result<LocalRunNetworkPolicy, SafeDbError>>;
  readLocalRunSettings?: ResolveChatLocalRunOptions["readLocalRunSettings"];
} = {}) => {
  const { control, picks, starts } = startingControl(picked, inserted, session);
  const refusalAudits: Parameters<
    ResolveChatLocalRunOptions["auditNetworkRefusal"]
  >[0][] = [];
  const resolved = await resolveChatLocalRun({
    runTarget: runTarget === "none" ? undefined : (runTarget ?? LOCAL),
    agentSandboxRequested,
    resumesPausedRun,
    featureAccessSnapshot: snapshotWith(granted),
    userId: USER_ID,
    organizationId: ORGANIZATION_ID,
    chatThreadId: THREAD_ID,
    workspaceIds: [],
    readApprovalCeiling,
    readLocalRunSettings:
      readLocalRunSettings ??
      (async () => {
        const policy = await readDesktopAIActionPolicy();
        if (policy.isErr()) {
          return Result.err(policy.error);
        }
        const maxApprovals = await readApprovalCeiling();
        if (maxApprovals.isErr()) {
          return Result.err(maxApprovals.error);
        }
        const network = await readNetworkPolicy();
        if (network.isErr()) {
          return Result.err(network.error);
        }
        return Result.ok({
          policy: policy.value,
          maxApprovals: maxApprovals.value,
          network: network.value,
        });
      }),
    readBrowserSiteGrants,
    readAgentPermissions,
    auditNetworkRefusal: async (refusal) => {
      refusalAudits.push(refusal);
      await Promise.resolve();
    },
    steeredQueue: unqueuedSteers,
    runtime: { control, runBell: createLocalRunBell() },
  });
  return { resolved, picks, starts, refusalAudits };
};

const refusalCodeOf = (
  resolved: Awaited<ReturnType<typeof resolve>>["resolved"],
) => {
  if (resolved.isOk()) {
    return null;
  }
  expect(HandlerError.is(resolved.error)).toBe(true);
  return HandlerError.is(resolved.error) ? resolved.error.code : null;
};

/**
 * The send is accepted and the turn's run starts: the failure the stored
 * turn ends with, and what the pick and the insert were asked.
 */
const start = async (
  options: Parameters<typeof resolve>[0] & {
    instructions?: string;
    messages?: readonly ModelMessage[];
    historyTrimmed?: boolean;
    onHistoryTrimmed?: () => void;
    handOverSignal?: AbortSignal;
  } = {},
) => {
  const {
    instructions = "",
    messages = [],
    historyTrimmed = false,
    onHistoryTrimmed,
    handOverSignal = new AbortController().signal,
    ...resolveOptions
  } = options;
  const { resolved, picks, starts, refusalAudits } =
    await resolve(resolveOptions);
  const run = resolved.isOk() ? resolved.value : undefined;
  if (run === undefined) {
    return panic("The send was refused before its turn could be stored");
  }
  const chunks: PublicStreamChunk[] = [];
  for await (const chunk of run.stream({
    chatRunId: "chat-run-1",
    chatTurnId: toSafeId<"chatTurn">(Bun.randomUUIDv7()),
    messages,
    instructions,
    resume: undefined,
    abortSignal: new AbortController().signal,
    handOverSignal,
    historyTrimmed,
    ...(onHistoryTrimmed === undefined ? {} : { onHistoryTrimmed }),
  })) {
    chunks.push(chunk);
  }
  const failed = chunks.find((chunk) => chunk.type === EventType.RUN_ERROR);
  return {
    // The run is opened before it fails, so the page reads a failed turn.
    types: chunks.map(({ type }) => type),
    failure: failed?.type === EventType.RUN_ERROR ? failed.code : undefined,
    picks,
    starts,
    refusalAudits,
  };
};

describe("a turn in a folder linked on the member's computer", () => {
  const LINK_ID = "0192f3a0-6b1c-7d2e-8f30-0000000000d1";
  const FOLDER = {
    desktopId: READY.desktopId,
    linkId: LINK_ID,
    name: "Smith v Jones",
  };
  const IN_FOLDER: ChatRunTarget = {
    kind: "local",
    harness: "codex",
    model: MODEL,
    approvals: "ask",
    reasoningEffort: null,
    folder: FOLDER,
  };
  const computerWith = (
    state: "available" | "offline",
    approved: boolean,
  ): PickedDesktop => ({
    ...READY,
    linkedFolders: [{ id: LINK_ID, name: FOLDER.name, state }],
    approvedFolderIds: approved ? [LINK_ID] : [],
  });

  test("starts only on the folder's computer and carries the link", async () => {
    const { picks, starts } = await start({
      runTarget: IN_FOLDER,
      picked: computerWith("available", true),
    });
    expect(picks).toEqual([
      expect.objectContaining({ harness: "codex", desktopId: READY.desktopId }),
    ]);
    expect(starts).toEqual([
      expect.objectContaining({
        desktopId: READY.desktopId,
        linkedFolderId: LINK_ID,
      }),
    ]);
  });

  test("fails with its own reason until the member allows the folder, and while it is not available", async () => {
    const pending = await start({
      runTarget: IN_FOLDER,
      picked: computerWith("available", false),
    });
    expect(pending.failure).toBe(
      AI_FAILURE_CODES.local_runner_folder_not_approved,
    );
    const offline = await start({
      runTarget: IN_FOLDER,
      picked: computerWith("offline", true),
    });
    expect(offline.failure).toBe(
      AI_FAILURE_CODES.local_runner_folder_unavailable,
    );
    const away = await start({
      runTarget: IN_FOLDER,
      picked: { type: "no_computer" },
    });
    expect(away.failure).toBe(AI_FAILURE_CODES.local_runner_folder_unavailable);
    for (const { starts } of [pending, offline, away]) {
      expect(starts).toEqual([]);
    }
  });
});

describe("a send for the member's computer, before anything is stored", () => {
  test("a turn without a local target stays on stella's own path", async () => {
    for (const runTarget of ["none", CHAT_CLOUD_RUN_TARGET] as const) {
      const { resolved, picks } = await resolve({ runTarget, granted: false });
      expect(resolved.isOk() && resolved.value).toBeUndefined();
      expect(picks).toEqual([]);
    }
  });

  test("a member without the feature is refused", async () => {
    const { resolved, picks } = await resolve({ granted: false });
    expect(refusalCodeOf(resolved)).toBe(CHAT_LOCAL_RUN_REFUSAL.unavailable);
    expect(picks).toEqual([]);
  });

  test("a turn cannot ask for the agent sandbox and a computer at once", async () => {
    const { resolved } = await resolve({ agentSandboxRequested: true });
    expect(refusalCodeOf(resolved)).toBe(
      CHAT_LOCAL_RUN_REFUSAL.conflictingRunMode,
    );
  });

  test("no computer's state refuses the send: it is accepted without one being picked", async () => {
    const states = [
      { type: "no_computer" },
      {
        type: "harness_unavailable",
        desktopId: Bun.randomUUIDv7(),
        report: { id: "codex", state: "needs_login", version: "0.50.0" },
      },
      READY,
    ] as const satisfies readonly PickedDesktop[];
    for (const picked of states) {
      const { resolved, picks } = await resolve({ picked });
      expect(resolved.isOk() && resolved.value?.harness).toBe("codex");
      expect(picks).toEqual([]);
    }
  });

  test("a resume of a turn on the member's computer is refused: its run's requests are answered beside the turn", async () => {
    let ceilingReads = 0;
    const { resolved, picks, starts } = await resolve({
      resumesPausedRun: true,
      picked: { type: "no_computer" },
      runTarget: { ...LOCAL, approvals: "full_auto" },
      readApprovalCeiling: async () => {
        ceilingReads += 1;
        return await Promise.resolve(Result.ok("ask"));
      },
    });
    expect(refusalCodeOf(resolved)).toBe(
      CHAT_LOCAL_RUN_REFUSAL.conflictingRunMode,
    );
    expect(
      resolved.isErr() && HandlerError.is(resolved.error)
        ? resolved.error.status
        : null,
    ).toBe(400);
    expect(picks).toEqual([]);
    expect(starts).toEqual([]);
    expect(ceilingReads).toBe(0);
  });

  test("an organization that keeps AI off members' computers refuses a new turn there before a computer is picked", async () => {
    let policyReads = 0;
    const readDesktopAIActionPolicy = async () => {
      policyReads += 1;
      return await Promise.resolve(Result.ok("off" as const));
    };
    const { resolved, picks, starts } = await resolve({
      readDesktopAIActionPolicy,
    });
    expect(refusalCodeOf(resolved)).toBe(
      CHAT_LOCAL_RUN_REFUSAL.organizationOff,
    );
    expect(
      resolved.isErr() && HandlerError.is(resolved.error)
        ? resolved.error.status
        : null,
    ).toBe(403);
    expect(picks).toEqual([]);
    expect(starts).toEqual([]);
    // A turn on stella's models is not held to it.
    const cloud = await resolve({
      runTarget: chatCloudRunTarget("ask"),
      readDesktopAIActionPolicy,
    });
    expect(cloud.resolved.isOk() ? cloud.resolved.value : "refused").toBe(
      undefined,
    );
    expect(policyReads).toBe(1);
  });

  test("a turn on stella's models is held to the same ceiling", async () => {
    const CEILINGS = ["ask", "auto", "full_auto"] as const;
    for (const ceiling of CEILINGS) {
      for (const approvals of DESKTOP_RUNNER_APPROVAL_MODES) {
        let ceilingReads = 0;
        const { resolved, picks } = await resolve({
          runTarget: chatCloudRunTarget(approvals),
          granted: false,
          readApprovalCeiling: async () => {
            ceilingReads += 1;
            return await Promise.resolve(Result.ok(ceiling));
          },
        });
        const within =
          DESKTOP_RUNNER_APPROVAL_MODES.indexOf(approvals) <=
          DESKTOP_RUNNER_APPROVAL_MODES.indexOf(ceiling);
        expect({ ceiling, approvals, code: refusalCodeOf(resolved) }).toEqual({
          ceiling,
          approvals,
          code: within ? null : CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit,
        });
        expect(resolved.isOk() ? resolved.value : "refused").toBe(
          within ? undefined : "refused",
        );
        // Plan and Ask fit every ceiling, so only a higher level reads it.
        expect(ceilingReads).toBe(
          approvals === "plan" || approvals === "ask" ? 0 : 1,
        );
        expect(picks).toEqual([]);
      }
    }
  });

  test("a new turn's run carries the member's website approvals as stored when it starts", async () => {
    const granted = ["https://fixture-library.test"];
    const { starts } = await start({
      readBrowserSiteGrants: async () =>
        await Promise.resolve(Result.ok(granted)),
    });
    expect(starts).toEqual([
      expect.objectContaining({ browserSiteGrants: granted }),
    ]);
  });

  describe("what the member lets the agent do without asking", () => {
    const allowed = {
      harness: "codex",
      subject: { type: "web_search" },
    } as const;
    const UPDATED: PickedDesktop = {
      ...READY,
      agentPermissionTypes: ["web_search"],
    };
    const written = localRunWebSearch({
      approvals: "ask",
      granted: [],
      harness: "codex",
      network: "open",
    });
    const instructions = `Before. ${LOCAL_RUN_WEB_SEARCH[written]} After.`;
    const startWith = async (options: Parameters<typeof start>[0]) => {
      const { starts } = await start({ instructions, ...options });
      const [sent] = starts;
      return sent === undefined
        ? panic("The turn started no run")
        : {
            agentPermissions: sent.agentPermissions,
            instructions: sent.instructions,
          };
    };
    const stored: ResolveChatLocalRunOptions["readAgentPermissions"] =
      async () => await Promise.resolve(Result.ok([allowed]));

    test("a run on a computer that understands it carries it, and its prompt says the search runs", async () => {
      expect(
        await startWith({ picked: UPDATED, readAgentPermissions: stored }),
      ).toEqual({
        agentPermissions: {
          granted: [{ type: "web_search" }],
          offered: ["web_search"],
        },
        instructions: `Before. ${LOCAL_RUN_WEB_SEARCH.indexed} After.`,
      });
    });

    test("without one, or with one for another agent, the run only offers it", async () => {
      const others: ResolveChatLocalRunOptions["readAgentPermissions"] =
        async () =>
          await Promise.resolve(
            Result.ok([{ ...allowed, harness: "antigravity" }]),
          );
      for (const options of [
        { picked: UPDATED },
        { picked: UPDATED, readAgentPermissions: others },
      ]) {
        expect(await startWith(options)).toEqual({
          agentPermissions: { granted: [], offered: ["web_search"] },
          instructions,
        });
      }
    });

    test("a computer that does not understand it is sent the run as before", async () => {
      expect(
        await startWith({ picked: READY, readAgentPermissions: stored }),
      ).toEqual({
        agentPermissions: { granted: [], offered: [] },
        instructions,
      });
    });

    test("a limit of the organization holds it, and nothing lasting is offered", async () => {
      const limited: readonly Parameters<typeof start>[0][] = [
        {
          readApprovalCeiling: async () =>
            await Promise.resolve(Result.ok("ask" as const)),
        },
        {
          picked: {
            ...UPDATED,
            harness: {
              ...READY.harness,
              capabilities: [...READY.harness.capabilities, "network_policy"],
            },
          },
          readNetworkPolicy: async () =>
            await Promise.resolve(Result.ok({ mode: "closed" } as const)),
        },
      ];
      for (const options of limited) {
        expect(
          await startWith({
            picked: UPDATED,
            readAgentPermissions: stored,
            ...options,
          }),
        ).toEqual({
          agentPermissions: { granted: [], offered: [] },
          instructions,
        });
      }
    });

    test("permissions that cannot be read fail the send", async () => {
      const failure = new DatabaseError({
        message: "permissions unavailable",
        cause: undefined,
      });
      const { resolved, picks } = await resolve({
        readAgentPermissions: async () =>
          await Promise.resolve(Result.err(failure)),
      });
      expect(resolved.isErr() && resolved.error).toBe(failure);
      expect(picks).toEqual([]);
    });
  });

  test("a refused resume reads no website approvals", async () => {
    let reads = 0;
    const { resolved } = await resolve({
      resumesPausedRun: true,
      readBrowserSiteGrants: async () => {
        reads += 1;
        return await Promise.resolve(Result.ok([]));
      },
    });
    expect(refusalCodeOf(resolved)).toBe(
      CHAT_LOCAL_RUN_REFUSAL.conflictingRunMode,
    );
    expect(reads).toBe(0);
  });

  test("website approvals that cannot be read fail the send", async () => {
    const failure = new DatabaseError({
      message: "grants unavailable",
      cause: undefined,
    });
    const { resolved, picks } = await resolve({
      readBrowserSiteGrants: async () =>
        await Promise.resolve(Result.err(failure)),
    });
    expect(resolved.isErr() && resolved.error).toBe(failure);
    expect(picks).toEqual([]);
  });

  test("a ceiling that cannot be read fails the send", async () => {
    const failure = new DatabaseError({
      message: "settings unavailable",
      cause: undefined,
    });
    const { resolved, picks } = await resolve({
      readApprovalCeiling: async () =>
        await Promise.resolve(Result.err(failure)),
    });
    expect(resolved.isErr() && resolved.error).toBe(failure);
    expect(picks).toEqual([]);
  });
});

describe("an accepted turn whose computer cannot take it", () => {
  test("fails with the reason for what the computer reports, after its run is opened", async () => {
    const cases = [
      [{ type: "no_computer" }, AI_FAILURE_CODES.local_runner_no_computer],
      [
        {
          type: "harness_unavailable",
          desktopId: Bun.randomUUIDv7(),
          report: { id: "codex", state: "needs_login", version: "0.50.0" },
        },
        AI_FAILURE_CODES.local_runner_needs_login,
      ],
      [
        {
          type: "harness_unavailable",
          desktopId: Bun.randomUUIDv7(),
          report: { id: "codex", state: "not_installed" },
        },
        AI_FAILURE_CODES.local_runner_harness_unavailable,
      ],
      [
        {
          type: "harness_unavailable",
          desktopId: Bun.randomUUIDv7(),
          report: null,
        },
        AI_FAILURE_CODES.local_runner_harness_unavailable,
      ],
      [
        {
          ...READY,
          harness: {
            ...READY.harness,
            models: [
              { id: "another-model", label: "Another", reasoningEfforts: [] },
            ],
          },
        },
        AI_FAILURE_CODES.local_runner_model_unavailable,
      ],
    ] as const satisfies readonly (readonly [PickedDesktop, string])[];
    for (const [picked, code] of cases) {
      const { failure, types, starts } = await start({ picked });
      expect(failure).toBe(code);
      expect(types.at(0)).toBe(EventType.RUN_STARTED);
      // Nothing is asked of a computer that cannot take the turn.
      expect(starts).toEqual([]);
    }
  });

  test("an approval mode the computer does not report fails with its own reason", async () => {
    for (const approvals of ["auto", "full_auto"] as const) {
      const { failure } = await start({ runTarget: { ...LOCAL, approvals } });
      expect(failure).toBe(AI_FAILURE_CODES.local_runner_approvals_unavailable);
    }
  });

  test("a reasoning effort the computer does not report for the model fails with its own reason", async () => {
    for (const reasoningEffort of ["max", "medium"] as const) {
      const { failure } = await start({
        runTarget: { ...LOCAL, reasoningEffort },
      });
      expect(failure).toBe(
        AI_FAILURE_CODES.local_runner_reasoning_effort_unavailable,
      );
    }
    for (const reasoningEffort of ["high", null] as const) {
      const { starts } = await start({
        runTarget: { ...LOCAL, reasoningEffort },
      });
      expect(starts).toEqual([expect.objectContaining({ reasoningEffort })]);
    }
  });

  test("a ready computer with the model is asked to start the run as picked", async () => {
    const { picks, starts } = await start();
    expect(picks).toEqual([
      {
        owner: { userId: USER_ID, organizationId: ORGANIZATION_ID },
        harness: "codex",
      },
    ]);
    expect(starts).toEqual([
      expect.objectContaining({
        desktopId: READY.desktopId,
        harness: "codex",
        harnessVersion: READY.harness.version,
        model: MODEL,
        approvals: "ask",
        linkedFolderId: null,
      }),
    ]);
  });

  test("the pick and the run's insert give one cause the same reason", async () => {
    // What the insert finds when the computer changed since the pick.
    const sameCause = [
      [{ type: "no_computer" }, { type: "no_computer" }],
      [
        {
          type: "harness_unavailable",
          desktopId: Bun.randomUUIDv7(),
          report: { id: "codex", state: "needs_login", version: "0.50.0" },
        },
        {
          type: "harness_unavailable",
          report: { id: "codex", state: "needs_login", version: "0.50.0" },
        },
      ],
      [
        { ...READY, harness: { ...READY.harness, models: [] } },
        { type: "model_unavailable" },
      ],
    ] as const satisfies readonly (readonly [
      PickedDesktop,
      StartLocalRunOutcome,
    ])[];
    for (const [picked, inserted] of sameCause) {
      const atPick = await start({ picked });
      const atInsert = await start({ inserted });
      expect(atPick.failure).toBeDefined();
      expect(atInsert.failure).toBe(atPick.failure ?? "");
      expect(atInsert.starts).toHaveLength(1);
    }
    // What only the insert can find.
    for (const [inserted, code] of [
      [{ type: "folder_busy" }, AI_FAILURE_CODES.local_runner_restoring],
      [{ type: "too_large" }, AI_FAILURE_CODES.local_runner_turn_too_large],
      [
        { type: "approvals_unavailable" },
        AI_FAILURE_CODES.local_runner_approvals_unavailable,
      ],
      [
        { type: "reasoning_effort_unavailable" },
        AI_FAILURE_CODES.local_runner_reasoning_effort_unavailable,
      ],
      [
        { type: "folder_unavailable" },
        AI_FAILURE_CODES.local_runner_folder_unavailable,
      ],
    ] as const satisfies readonly (readonly [StartLocalRunOutcome, string])[]) {
      expect((await start({ inserted })).failure).toBe(code);
    }
  });
});

describe("an accepted turn under the organization's network policy", () => {
  const CLOSED = async () =>
    await Promise.resolve(Result.ok({ mode: "closed" } as const));
  const ALLOWLIST: LocalRunNetworkPolicy = {
    mode: "allowlist",
    domains: ["registry.npmjs.org"],
  };
  const KEEPS_LIMIT = {
    ...READY,
    harness: {
      ...READY.harness,
      capabilities: [...READY.harness.capabilities, "network_policy"],
    },
  } as const satisfies PickedDesktop;

  test("an open network starts the run open, and audits nothing", async () => {
    const { starts, refusalAudits } = await start();
    expect(starts).toEqual([
      expect.objectContaining({ network: { mode: "open" } }),
    ]);
    expect(refusalAudits).toEqual([]);
  });

  test("a limited network reaches the run as stored when the turn starts", async () => {
    const { starts } = await start({
      picked: KEEPS_LIMIT,
      readNetworkPolicy: async () =>
        await Promise.resolve(Result.ok(ALLOWLIST)),
    });
    expect(starts).toEqual([expect.objectContaining({ network: ALLOWLIST })]);
  });

  test("a harness that does not keep the limit is refused typed before the run starts, and the refusal is audited once", async () => {
    const { failure, types, starts, refusalAudits } = await start({
      readNetworkPolicy: CLOSED,
    });
    expect(failure).toBe(
      AI_FAILURE_CODES.local_runner_network_policy_unavailable,
    );
    expect(types.at(0)).toBe(EventType.RUN_STARTED);
    expect(starts).toEqual([]);
    expect(refusalAudits).toEqual([{ harness: "codex", network: "closed" }]);
  });

  test("a computer that refuses the limit at the run's insert ends the turn the same way, audited", async () => {
    const { failure, starts, refusalAudits } = await start({
      picked: KEEPS_LIMIT,
      inserted: { type: "network_policy_unavailable" },
      readNetworkPolicy: CLOSED,
    });
    expect(failure).toBe(
      AI_FAILURE_CODES.local_runner_network_policy_unavailable,
    );
    expect(starts).toHaveLength(1);
    expect(refusalAudits).toHaveLength(1);
  });

  test("a policy that cannot be read fails the send", async () => {
    const failure = new DatabaseError({
      message: "settings unavailable",
      cause: undefined,
    });
    const { resolved, picks } = await resolve({
      readNetworkPolicy: async () => await Promise.resolve(Result.err(failure)),
    });
    expect(resolved.isErr() && resolved.error).toBe(failure);
    expect(picks).toEqual([]);
  });
});

describe("answering a run's approval beside its turn", () => {
  test("each runner decision is an answer the member can send, and nothing else is", () => {
    for (const decision of DESKTOP_RUNNER_APPROVAL_DECISIONS) {
      expect(
        v.parse(chatLocalRunRequestAnswerSchema, {
          type: "approval",
          decision,
        }),
      ).toEqual({ type: "approval", decision });
    }
    for (const unclear of [
      { type: "approval", decision: "yes" },
      { type: "approval", decision: true },
      { type: "approval" },
      { approved: true },
    ]) {
      expect(
        v.safeParse(chatLocalRunRequestAnswerSchema, unclear).success,
      ).toBe(false);
    }
  });
});

/** A send that asks for the agent sandbox. */
const SANDBOX = { runMode: CHAT_RUN_MODE.agent };
const CONSULT: ChatConsultRequest = {
  workers: [
    { kind: "local", harness: "claude-code", modelId: "claude-sonnet-4-6" },
    { kind: "local", harness: "codex", modelId: MODEL },
  ],
};

/**
 * The level a turn runs at on stella's models when its send names no target, a
 * consult or one for the agent sandbox: by where its thread runs, the level
 * stored there, and the organization's ceiling now.
 */
const STELLA_LEVELS = {
  cloud: {
    plan: { ask: "plan", auto: "plan", full_auto: "plan" },
    ask: { ask: "ask", auto: "ask", full_auto: "ask" },
    auto: { ask: "ask", auto: "auto", full_auto: "auto" },
    full_auto: { ask: "ask", auto: "auto", full_auto: "full_auto" },
  },
  local: {
    plan: { ask: "plan", auto: "plan", full_auto: "plan" },
    ask: { ask: "ask", auto: "ask", full_auto: "ask" },
    auto: { ask: "ask", auto: "ask", full_auto: "ask" },
    full_auto: { ask: "ask", auto: "ask", full_auto: "ask" },
  },
} as const satisfies Record<
  ChatRunTarget["kind"],
  Record<
    DesktopRunnerApprovalMode,
    Record<ChatLocalRunApprovalCeiling, DesktopRunnerApprovalMode>
  >
>;

/** Where the rule places a turn. */
const placedAt = async <E>(
  turn: Parameters<typeof turnRunTarget<E>>[0],
): Promise<Result<ChatRunTarget, E>> =>
  (await turnRunTarget(turn)).map(({ runTarget }) => runTarget);

type QueuedPlace =
  Awaited<ReturnType<typeof queuedTurnRunTarget>> extends Result<
    infer TPlace,
    unknown
  >
    ? TPlace
    : never;
const placementOf = (place: QueuedPlace) =>
  place.type === "placed"
    ? place.placement
    : panic(`The message was not placed: ${place.type}`);

describe("a thread's stored run target", () => {
  test("a target survives the thread columns, the default cloud level as a choice of its own", () => {
    for (const approvals of DESKTOP_RUNNER_APPROVAL_MODES) {
      const target: ChatRunTarget = { ...LOCAL, approvals };
      expect(chatRunTargetOf(storedChatRunTarget(target))).toEqual(target);
    }
    for (const reasoningEffort of DESKTOP_RUNNER_REASONING_EFFORTS) {
      const target: ChatRunTarget = { ...LOCAL, reasoningEffort };
      expect(chatRunTargetOf(storedChatRunTarget(target))).toEqual(target);
    }
    for (const approvals of DESKTOP_RUNNER_APPROVAL_MODES) {
      const target = chatCloudRunTarget(approvals);
      expect(chatRunTargetOf(storedChatRunTarget(target))).toEqual(target);
    }
    expect(storedChatRunTarget(CHAT_CLOUD_RUN_TARGET)).toEqual({
      chatLocalRunTarget: null,
      chatCloudApprovals: CHAT_CLOUD_RUN_TARGET.approvals,
    });
    expect(chatRunTargetOf(NO_STORED_CHAT_RUN_TARGET)).toEqual(
      CHAT_CLOUD_RUN_TARGET,
    );
  });

  test("a send keeps the stored target only when it runs the same way", () => {
    expect(
      sameChatRunTarget(LOCAL, chatRunTargetOf(storedChatRunTarget(LOCAL))),
    ).toBe(true);
    expect(
      sameChatRunTarget(CHAT_CLOUD_RUN_TARGET, CHAT_CLOUD_RUN_TARGET),
    ).toBe(true);
    expect(
      sameChatRunTarget(CHAT_CLOUD_RUN_TARGET, chatCloudRunTarget("full_auto")),
    ).toBe(false);
    for (const other of [
      CHAT_CLOUD_RUN_TARGET,
      { ...LOCAL, model: `${MODEL}-mini` },
      { ...LOCAL, approvals: "full_auto" },
      { ...LOCAL, reasoningEffort: "high" },
    ] satisfies ChatRunTarget[]) {
      expect(sameChatRunTarget(LOCAL, other)).toBe(false);
      expect(sameChatRunTarget(other, LOCAL)).toBe(false);
    }
  });

  test("a turn runs where its send names, else where its thread runs", async () => {
    const readApprovalCeiling = async () =>
      await Promise.resolve(Result.ok("ask" as const));
    const targets = [CHAT_CLOUD_RUN_TARGET, LOCAL] satisfies ChatRunTarget[];
    for (const thread of targets) {
      for (const requested of targets) {
        for (const named of [{}, SANDBOX]) {
          expect(
            await placedAt({
              readApprovalCeiling,
              send: { ...named, runTarget: requested },
              thread,
            }),
          ).toEqual(Result.ok(requested));
        }
      }
      expect(await placedAt({ readApprovalCeiling, send: {}, thread })).toEqual(
        Result.ok(thread),
      );
      // The agent sandbox is a place of its own, never the thread's computer.
      expect(
        await placedAt({ readApprovalCeiling, send: SANDBOX, thread }),
      ).toEqual(Result.ok(CHAT_CLOUD_RUN_TARGET));
    }
  });

  test("a turn whose send names no level runs at the thread's, held to the ceiling", async () => {
    for (const mode of DESKTOP_RUNNER_APPROVAL_MODES) {
      for (const thread of [
        chatCloudRunTarget(mode),
        { ...LOCAL, approvals: mode },
      ] satisfies ChatRunTarget[]) {
        for (const ceiling of CHAT_LOCAL_RUN_APPROVAL_CEILINGS) {
          const turn = {
            readApprovalCeiling: async () =>
              await Promise.resolve(Result.ok(ceiling)),
            thread,
          };
          const approvals = isApprovalModeWithin(mode, ceiling)
            ? mode
            : ceiling;
          expect(await placedAt({ ...turn, send: {} })).toEqual(
            Result.ok({ ...thread, approvals }),
          );
          // A level the send names is never changed for it.
          expect(
            await placedAt({ ...turn, send: { runTarget: thread } }),
          ).toEqual(Result.ok(thread));
        }
      }
    }
  });

  test("a turn the server started stays where it was placed", async () => {
    const placement = (
      await turnRunTarget({
        readApprovalCeiling: async () =>
          await Promise.resolve(Result.ok("ask" as const)),
        send: {},
        thread: { ...LOCAL, approvals: "full_auto" },
      })
    ).unwrap();
    for (const thread of [
      chatCloudRunTarget("full_auto"),
      { ...LOCAL, approvals: "full_auto" },
    ] satisfies ChatRunTarget[]) {
      expect(
        await placedAt({
          readApprovalCeiling: () => panic("Its placement held the ceiling"),
          send: {},
          serverStarted: { placement },
          thread,
        }),
      ).toEqual(Result.ok(LOCAL));
    }
  });

  test("a queued message runs in its shown place, never with more than its thread allows now", async () => {
    const AGENT = {
      kind: "local",
      harness: LOCAL.harness,
      model: `${MODEL}-default`,
      reasoningEffort: null,
    } as const;
    const levels = DESKTOP_RUNNER_APPROVAL_MODES;
    for (const shown of [CHAT_CLOUD_RUN_TARGET, LOCAL]) {
      for (const mode of levels) {
        for (const thread of [
          chatCloudRunTarget(mode),
          { ...LOCAL, approvals: mode },
        ] satisfies ChatRunTarget[]) {
          for (const ceiling of CHAT_LOCAL_RUN_APPROVAL_CEILINGS) {
            const place = (
              await queuedTurnRunTarget({
                accepted: "full_auto",
                readAgentOnComputer: async () =>
                  await Promise.resolve(
                    Result.ok({
                      type: "found",
                      agent: AGENT,
                      approvalModes: levels,
                    }),
                  ),
                readApprovalCeiling: async () =>
                  await Promise.resolve(Result.ok(ceiling)),
                send: {},
                shownPlace: chatRunPlaceOf(shown),
                thread,
              })
            ).unwrap();
            const placement = placementOf(place);
            const target = placement.runTarget;
            const stayed = shown.kind === thread.kind;
            const most = stayed ? ceiling : "ask";
            const approvals = isApprovalModeWithin(mode, most) ? mode : most;
            const moved =
              shown.kind === "cloud"
                ? chatCloudRunTarget(approvals)
                : { ...AGENT, approvals };
            expect(target).toEqual(stayed ? { ...thread, approvals } : moved);
            // Under the lock it holds to the thread as it is by then.
            for (const later of levels) {
              for (const now of [
                chatCloudRunTarget(later),
                { ...LOCAL, approvals: later },
              ] satisfies ChatRunTarget[]) {
                expect(placement.matchesThread(now)).toBe(
                  now.kind === thread.kind &&
                    isApprovalModeWithin(approvals, later),
                );
              }
            }
          }
        }
      }
    }
  });

  test("a queued consult or agent sandbox message is placed as a send", async () => {
    for (const send of [{ consult: CONSULT }, SANDBOX]) {
      const turn = {
        readApprovalCeiling: async () =>
          await Promise.resolve(Result.ok("ask" as const)),
        send,
        thread: { ...LOCAL, approvals: "full_auto" },
      } as const;
      const queued = (
        await queuedTurnRunTarget({
          accepted: "full_auto",
          ...turn,
          readAgentOnComputer: () => panic("Its shown place decides nothing"),
          shownPlace: chatRunPlaceOf(CHAT_CLOUD_RUN_TARGET),
        })
      ).unwrap();
      expect(placementOf(queued).runTarget).toEqual(
        (await placedAt(turn)).unwrap(),
      );
    }
  });

  test("a queued message runs at a level its shown agent offers, or not at all", async () => {
    const { approvals: _level, ...agent } = LOCAL;
    const placeAt = async (
      found: AgentOnComputer,
      level: DesktopRunnerApprovalMode,
    ) =>
      (
        await queuedTurnRunTarget({
          accepted: "full_auto",
          readAgentOnComputer: async () =>
            await Promise.resolve(Result.ok(found)),
          readApprovalCeiling: () => panic("Nothing to hold to a ceiling"),
          send: {},
          shownPlace: chatRunPlaceOf(LOCAL),
          thread: chatCloudRunTarget(level),
        })
      ).unwrap();
    const offers: (DesktopRunnerApprovalMode[] | null)[] = [
      ["ask", "auto", "full_auto"],
      ["plan", "ask"],
      null,
    ];
    for (const approvalModes of offers) {
      const found: AgentOnComputer = { type: "found", agent, approvalModes };
      for (const level of ["ask", "auto", "full_auto"] as const) {
        expect(placementOf(await placeAt(found, level)).runTarget).toEqual({
          ...agent,
          approvals: "ask",
        });
      }
      const atPlan = await placeAt(found, "plan");
      if (approvalModes?.includes("plan") === false) {
        expect(atPlan).toEqual({ type: "no-level" });
      } else {
        expect(placementOf(atPlan).runTarget).toMatchObject({
          approvals: "plan",
        });
      }
    }
    // Why the agent takes no turn is passed on as it was found.
    const unreported = { type: "not-reported" } as const;
    expect(await placeAt(unreported, "ask")).toEqual(unreported);
  });

  test("only the rule places a turn the server starts", () => {
    expectTypeOf<{ runTarget: ChatRunTarget }>().not.toExtend<
      ServerStartedChatTurn["placement"]
    >();
  });

  test("a consult or an agent sandbox turn that names no target runs on stella's models within its thread's level", async () => {
    for (const mode of DESKTOP_RUNNER_APPROVAL_MODES) {
      for (const stored of [
        chatCloudRunTarget(mode),
        { ...LOCAL, approvals: mode },
      ] satisfies ChatRunTarget[]) {
        const thread = chatRunTargetOf(storedChatRunTarget(stored));
        for (const ceiling of CHAT_LOCAL_RUN_APPROVAL_CEILINGS) {
          for (const send of [
            SANDBOX,
            { consult: CONSULT },
            { ...SANDBOX, consult: CONSULT },
          ]) {
            const runTarget = (
              await placedAt({
                readApprovalCeiling: async () =>
                  await Promise.resolve(Result.ok(ceiling)),
                send,
                thread,
              })
            ).unwrap();
            expect(runTarget).toEqual({
              kind: "cloud",
              approvals: STELLA_LEVELS[stored.kind][mode][ceiling],
            });
          }
        }
      }
    }
  });

  test("a thread stores the target its send names, and keeps its own when none is named", () => {
    const auto = chatCloudRunTarget("auto");
    const fullAuto = { ...LOCAL, approvals: "full_auto" } as const;
    const stores = (
      send: Pick<
        Parameters<typeof threadRunTargetToStore>[0],
        "requested" | "thread"
      >,
    ) => threadRunTargetToStore({ ...send, resumed: false });
    for (const thread of [CHAT_CLOUD_RUN_TARGET, auto, LOCAL]) {
      expect(stores({ requested: fullAuto, thread })).toEqual(fullAuto);
      expect(stores({ requested: thread, thread })).toBeNull();
      expect(stores({ requested: undefined, thread })).toBeNull();
      expect(
        threadRunTargetToStore({
          requested: fullAuto,
          resumed: true,
          thread,
        }),
      ).toBeNull();
    }
    expect(stores({ requested: auto, thread: CHAT_CLOUD_RUN_TARGET })).toEqual(
      auto,
    );
    // One turn on stella's models moves no thread off its computer.
    expect(stores({ requested: auto, thread: LOCAL })).toBeNull();
  });

  test("a ceiling that cannot be read lets no turn run above what every one allows", async () => {
    const failure = "unread";
    const read = async (approvals: DesktopRunnerApprovalMode) =>
      await placedAt({
        readApprovalCeiling: async () =>
          await Promise.resolve(Result.err(failure)),
        send: {},
        thread: chatCloudRunTarget(approvals),
      });
    expect(await read("ask")).toEqual(Result.ok(CHAT_CLOUD_RUN_TARGET));
    expect(await read("auto")).toEqual(Result.err(failure));
  });

  test("a stored value the contract no longer accepts reads as cloud", () => {
    for (const stored of [
      { ...LOCAL, harness: "opencode" },
      { ...LOCAL, model: "" },
      { ...LOCAL, approvals: "bypass" },
      { ...LOCAL, reasoningEffort: "turbo" },
      "codex::gpt-5-codex",
      {},
    ]) {
      expect(
        chatRunTargetOf({
          chatLocalRunTarget: stored,
          chatCloudApprovals: null,
        }),
      ).toEqual(CHAT_CLOUD_RUN_TARGET);
      expect(
        chatRunTargetOf({
          chatLocalRunTarget: null,
          chatCloudApprovals: stored,
        }),
      ).toEqual(CHAT_CLOUD_RUN_TARGET);
    }
  });

  test("a send that names no approval mode asks, and leaves the effort to the harness", () => {
    expect(
      v.parse(chatRunTargetSchema, {
        kind: "local",
        harness: "codex",
        model: MODEL,
      }),
    ).toEqual(LOCAL);
    expect(
      v.safeParse(chatRunTargetSchema, { ...LOCAL, approvals: "bypass" })
        .success,
    ).toBe(false);
  });
});

describe("bounded transcript handoff before desktop run admission", () => {
  const ASSIGNED = {
    type: "assigned",
    runId: "0192f3a0-6b1c-7d2e-8f30-0000000000f1",
  } as const satisfies StartLocalRunOutcome;

  test("a fresh session switching mid-thread bounds > MAX_RUN_MESSAGES transcripts once and notifies trimming", async () => {
    const history: ModelMessage[] = [];
    for (let i = 0; i < 520; i += 1) {
      history.push({ role: "user", content: `Question ${i}` });
      history.push({ role: "assistant", content: `Answer ${i}` });
    }
    const latest: ModelMessage = { role: "user", content: "Final switch turn" };
    let trimmedCount = 0;
    const { starts } = await start({
      inserted: ASSIGNED,
      session: { type: "fresh" },
      messages: [...history, latest],
      handOverSignal: AbortSignal.abort(),
      onHistoryTrimmed: () => {
        trimmedCount += 1;
      },
    });
    expect(starts).toHaveLength(1);
    const admitted = starts[0];
    expect(admitted).toBeDefined();
    if (admitted === undefined) {
      return;
    }
    expect(admitted.messages.length).toBeLessThanOrEqual(MAX_RUN_MESSAGES);
    expect(admitted.messages.length).toBeGreaterThan(1);
    expect(admitted.messages.at(-1)).toEqual({ ...latest });
    expect(fitsRunStartWireFrame(admitted)).toBe(true);
    expect(trimmedCount).toBe(1);
  });

  test("a lost session compacts oversized tool history instead of collapsing to latest-only and notifies trimming", async () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "Inspect the bundle." },
      {
        role: "assistant",
        content: "Reading files.",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "mcp__stella__read_document", arguments: "{}" },
          },
        ],
      },
      { role: "tool", toolCallId: "c1", content: "z".repeat(4_500_000) },
      { role: "user", content: "Summarize clause 9." },
    ];
    let trimmedCount = 0;
    const { starts } = await start({
      inserted: ASSIGNED,
      session: { type: "lost", reason: "session_not_saved" },
      messages,
      handOverSignal: AbortSignal.abort(),
      onHistoryTrimmed: () => {
        trimmedCount += 1;
      },
    });
    expect(starts).toHaveLength(1);
    const admitted = starts[0];
    expect(admitted).toBeDefined();
    if (admitted === undefined) {
      return;
    }
    expect(admitted.messages.length).toBe(4);
    expect(admitted.messages.at(-1)).toEqual({
      role: "user",
      content: "Summarize clause 9.",
    });
    expect(fitsRunStartWireFrame(admitted)).toBe(true);
    expect(trimmedCount).toBe(1);
  });

  test.each([
    { session: { type: "fresh" }, notices: 1 },
    { session: { type: "lost", reason: "session_not_saved" }, notices: 1 },
    { session: { type: "resume", sessionId: "session-123" }, notices: 0 },
    {
      session: {
        type: "fork",
        sessionId: "session-123",
        boundary: "turn-2",
      },
      notices: 0,
    },
  ] as const)(
    "history the send cut is told where the session starts from it, and one that keeps its own says nothing ($session.type)",
    async ({ session, notices }) => {
      let trimmedCount = 0;
      const { starts } = await start({
        inserted: ASSIGNED,
        session,
        messages: [{ role: "user", content: "Summarize clause 9." }],
        historyTrimmed: true,
        handOverSignal: AbortSignal.abort(),
        onHistoryTrimmed: () => {
          trimmedCount += 1;
        },
      });
      expect(starts).toHaveLength(1);
      expect(trimmedCount).toBe(notices);
    },
  );

  test("a resumed session keeps bounded fallback history without firing the standalone trim notice", async () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "Inspect the bundle." },
      {
        role: "assistant",
        content: "Reading files.",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "mcp__stella__read_document", arguments: "{}" },
          },
        ],
      },
      { role: "tool", toolCallId: "c1", content: "z".repeat(4_500_000) },
      { role: "user", content: "Continue on clause 10." },
    ];
    let trimmedCount = 0;
    const { starts } = await start({
      inserted: ASSIGNED,
      session: { type: "resume", sessionId: "session-123" },
      messages,
      handOverSignal: AbortSignal.abort(),
      onHistoryTrimmed: () => {
        trimmedCount += 1;
      },
    });
    expect(starts).toHaveLength(1);
    const admitted = starts[0];
    expect(admitted).toBeDefined();
    if (admitted === undefined) {
      return;
    }
    expect(admitted.messages.length).toBe(4);
    expect(fitsRunStartWireFrame(admitted)).toBe(true);
    expect(trimmedCount).toBe(0);
  });

  test("a forked session keeps bounded fallback history and rejected admission never notifies trimming", async () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "Inspect the bundle." },
      {
        role: "assistant",
        content: "Reading files.",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "mcp__stella__read_document", arguments: "{}" },
          },
        ],
      },
      { role: "tool", toolCallId: "c1", content: "z".repeat(4_500_000) },
      { role: "user", content: "Fork from here." },
    ];
    let forkTrimmed = 0;
    const forked = await start({
      inserted: ASSIGNED,
      session: { type: "fork", sessionId: "session-123", boundary: "turn-2" },
      messages,
      handOverSignal: AbortSignal.abort(),
      onHistoryTrimmed: () => {
        forkTrimmed += 1;
      },
    });
    expect(forked.starts).toHaveLength(1);
    expect(forked.starts[0]?.messages.length).toBe(4);
    expect(forkTrimmed).toBe(0);

    let rejectedTrimmed = 0;
    const rejected = await start({
      inserted: TOO_LARGE,
      session: { type: "fresh" },
      messages,
      onHistoryTrimmed: () => {
        rejectedTrimmed += 1;
      },
    });
    expect(rejected.failure).toBe(AI_FAILURE_CODES.local_runner_turn_too_large);
    expect(rejectedTrimmed).toBe(0);
  });
});
