import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import type { DesktopRunnerHarnessReport } from "@stll/api-contract/desktop-runner";

import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import { AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE } from "@/api/lib/ai-config-response";
import {
  chooseComputer,
  type CloudSide,
  type ComputerGap,
  type ComputerSide,
  type ComputerSideDeps,
  decideActionPlace,
  readCloudSide,
  readComputerSide,
  recordedReason,
  refusalBeforeStart,
  type SettledCloudSide,
  standingGap,
} from "@/api/lib/ai-execution/action-place";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type ReadableStoredChat,
  THREAD_STORED_CONTENT_SEND_MODE,
} from "@/api/lib/chat/thread-stored-content-send-mode";
import {
  MAX_OPEN_COMPLETIONS_PER_MEMBER,
  type MemberRunner,
} from "@/api/lib/desktop-runner/store";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import type { ActionKind } from "@/api/lib/rate-limit/action-kinds";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const USER = asTestRaw<SafeId<"user">>("user-1");
const ORG = asTestRaw<SafeId<"organization">>("org-1");
const OWNER = { userId: USER, organizationId: ORG };

const ready = (
  id: "codex" | "claude-code",
  capabilities: readonly string[] = ["completion"],
): DesktopRunnerHarnessReport =>
  asTestRaw<DesktopRunnerHarnessReport>({
    id,
    state: "ready",
    version: "1.0.0",
    capabilities,
    approvalModes: ["ask"],
    models: [
      { id: `${id}-small`, label: "Small", reasoningEfforts: [] },
      {
        id: `${id}-default`,
        label: "Default",
        isDefault: true,
        reasoningEfforts: [],
      },
    ],
  });

const limited = (
  id: "codex" | "claude-code",
  resetsAt: string,
): DesktopRunnerHarnessReport => ({
  id,
  state: "limit_until",
  version: "1.0.0",
  resetsAt,
});

const needsLogin = (
  id: "codex" | "claude-code",
): DesktopRunnerHarnessReport => ({
  id,
  state: "needs_login",
  version: "1.0.0",
});

const runner = (
  desktopId: string,
  harnesses: readonly DesktopRunnerHarnessReport[],
  connected = true,
): MemberRunner => ({
  desktopId,
  appVersion: "1.0.0",
  connected,
  lastSeenAt: new Date(0),
  harnesses,
  linkedFolders: [],
  approvedFolderIds: [],
});

const choose = (
  runners: readonly MemberRunner[],
  openCompletions = 0,
): ComputerSide =>
  chooseComputer({
    runners,
    openCompletions,
    maxOpenCompletions: MAX_OPEN_COMPLETIONS_PER_MEMBER,
  });

const gap = (expected: ComputerGap): ComputerSide => ({
  type: "gap",
  gap: expected,
});

describe("which of the member's computers takes a completion", () => {
  test("the newest connected one's first harness that takes completions, at its default model", () => {
    expect(
      choose([
        runner("desk-gone", [ready("codex")], false),
        runner("desk-new", [
          ready("codex", ["approvals"]),
          ready("claude-code"),
        ]),
        runner("desk-old", [ready("codex")]),
      ]),
    ).toMatchObject({
      type: "computer",
      computer: {
        desktopId: "desk-new",
        harness: { id: "claude-code" },
        model: "claude-code-default",
      },
    });
  });

  test("none, with what the member's computers say", () => {
    expect(choose([])).toEqual(gap({ type: "not_connected" }));
    expect(choose([runner("desk-1", [ready("codex")], false)])).toEqual(
      gap({ type: "not_connected" }),
    );
    expect(
      choose(
        [runner("desk-1", [ready("codex")])],
        MAX_OPEN_COMPLETIONS_PER_MEMBER,
      ),
    ).toEqual(gap({ type: "busy" }));
    expect(choose([runner("desk-1", [ready("codex", ["approvals"])])])).toEqual(
      gap({ type: "harness_unavailable" }),
    );
    expect(choose([runner("desk-1", [needsLogin("codex")])])).toEqual(
      gap({ type: "needs_login" }),
    );
  });

  test("a reached limit names the earliest reset, before a missing sign-in", () => {
    expect(
      choose([
        runner("desk-1", [
          needsLogin("codex"),
          limited("claude-code", "2026-12-02T00:00:00.000Z"),
        ]),
        runner("desk-2", [limited("codex", "2026-12-01T00:00:00.000Z")]),
      ]),
    ).toEqual(gap({ type: "limited", resetsAt: "2026-12-01T00:00:00.000Z" }));
  });
});

const deps = (
  overrides: Partial<ComputerSideDeps> = {},
  runners: readonly MemberRunner[] = [runner("desk-1", [ready("claude-code")])],
) => {
  let reads = 0;
  const control: ComputerSideDeps["control"] = {
    readMemberRunners: async () => {
      reads += 1;
      return await Promise.resolve(Result.ok([...runners]));
    },
    countOpenCompletionRuns: async () => {
      reads += 1;
      return await Promise.resolve(Result.ok(0));
    },
  };
  return {
    reads: () => reads,
    deps: {
      control,
      readAccess: async () => await Promise.resolve("allowed" as const),
      ...overrides,
    },
  };
};

const ACTION = { ...OWNER, actionKind: "entities.suggest-placements" } as const;

describe("the computer side of an action", () => {
  test("work of many completions leaves one of the member's places free for other work", async () => {
    const { deps: working } = deps();
    const withOpen = (open: number): ComputerSideDeps => ({
      ...working,
      control: {
        ...working.control,
        countOpenCompletionRuns: async () =>
          await Promise.resolve(Result.ok(open)),
      },
    });
    const sideOf = async (actionKind: ActionKind, open: number) =>
      (await readComputerSide(withOpen(open), { ...OWNER, actionKind })).type;
    const last = MAX_OPEN_COMPLETIONS_PER_MEMBER - 1;
    for (const kind of [
      "documents.describe",
      "report-export.background",
      "report-export.start",
      "templates.fill",
    ] as const) {
      expect(await sideOf(kind, last - 1)).toBe("computer");
      expect(await sideOf(kind, last)).toBe("gap");
    }
    expect(await sideOf("entities.suggest-placements", last)).toBe("computer");
  });

  test("a kind no computer runs, or work without a member, has a standing gap", () => {
    expect(standingGap({ actionKind: "chat.send", userId: USER })).toEqual({
      type: "no_desktop_path",
    });
    expect(
      standingGap({
        actionKind: "time-entries.polish-narrative",
        userId: null,
      }),
    ).toEqual({ type: "no_acting_member" });
    expect(
      standingGap({
        actionKind: "time-entries.polish-narrative",
        userId: USER,
      }),
    ).toBeNull();
  });

  test.each(["organization_off", "feature_off"] as const)(
    "no computer is asked when it is %s",
    async (access) => {
      const off = deps({
        readAccess: async () => await Promise.resolve(access),
      });
      expect(await readComputerSide(off.deps, ACTION)).toEqual(
        gap({ type: access }),
      );
      expect(off.reads()).toBe(0);
    },
  );

  test("a failed read is told apart from an absent computer", async () => {
    const access = deps({
      readAccess: async () => await Promise.resolve("unreadable"),
    });
    expect(await readComputerSide(access.deps, ACTION)).toEqual(
      gap({ type: "policy_unreadable" }),
    );
    const { deps: working } = deps();
    expect(
      await readComputerSide(
        {
          ...working,
          control: {
            ...working.control,
            countOpenCompletionRuns: async () =>
              await Promise.resolve(
                Result.err(new DatabaseError({ message: "unavailable" })),
              ),
          },
        },
        ACTION,
      ),
    ).toEqual(gap({ type: "computers_unreadable" }));
  });
});

describe("where an action goes", () => {
  const computer = choose([runner("desk-1", [ready("claude-code")])]);
  const usable: SettledCloudSide = { type: "usable" };
  const refusal = new HandlerError({ status: 403, message: "No cloud model" });
  const noModel: SettledCloudSide = { type: "no_model", refusal };
  const decide = async (side: ComputerSide, cloud: SettledCloudSide) =>
    await decideActionPlace({
      cloud,
      readComputer: async () => await Promise.resolve(side),
    });

  test("to the computer first, whether or not a cloud model stands behind it", async () => {
    for (const cloud of [usable, noModel]) {
      expect((await decide(computer, cloud)).type).toBe("computer");
    }
  });

  test("to the cloud, or nowhere with the reason, when no computer takes it", async () => {
    const side = gap({ type: "needs_login" });
    expect(await decide(side, usable)).toEqual({
      type: "cloud",
      gap: { type: "needs_login" },
    });
    expect(await decide(side, noModel)).toMatchObject({
      type: "none",
      refusal: {
        reason: { type: "needs_login" },
        code: AI_FAILURE_CODES.local_runner_needs_login,
      },
    });
  });

  test("nowhere for a member barred from AI work, whose computer is not read", async () => {
    let reads = 0;
    const place = await decideActionPlace({
      cloud: { type: "barred", refusal },
      readComputer: async () => {
        reads += 1;
        return await Promise.resolve(computer);
      },
    });
    expect(place).toMatchObject({
      type: "none",
      refusal: {
        reason: { type: "barred" },
        status: refusal.status,
        message: refusal.message,
      },
    });
    expect(reads).toBe(0);
  });

  test("an organization's status decides whether the computer may stand in", () => {
    const side = (orgAIConfigStatus: OrgAIConfigStatus) =>
      readCloudSide({
        orgAIConfigStatus,
        orgAIConfig: null,
        dataClass: "customer",
        task: "short-text",
      });
    expect(side(ORG_AI_CONFIG_STATUS.ownKeyRequired)).toMatchObject({
      type: "no_model",
      refusal: { code: AI_FAILURE_CODES.own_key_required },
    });
    expect(side(ORG_AI_CONFIG_STATUS.memberAssignmentRequired)).toMatchObject({
      type: "barred",
      refusal: { code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE },
    });
    expect(side(ORG_AI_CONFIG_STATUS.unreadable).type).toBe("unreadable");
  });

  test("a cloud answer records why the computer gave none", () => {
    expect(
      (
        [
          { type: "not_connected" },
          { type: "computers_unreadable" },
          { type: "went_away" },
          { type: "busy" },
          { type: "limited", resetsAt: null },
          { type: "needs_login" },
          { type: "timed_out" },
          { type: "invalid_answer" },
          { type: "organization_off" },
        ] satisfies ComputerGap[]
      ).map(recordedReason),
    ).toEqual([
      "desktop_not_connected",
      "desktop_not_connected",
      "desktop_not_connected",
      "desktop_busy",
      "harness_limited",
      "harness_unavailable",
      "desktop_refused",
      "invalid_result",
      "organization_disallows",
    ]);
  });
});

describe("whether anything can run an action, before its caller starts work", () => {
  const refusal = new HandlerError({ status: 403, message: "No cloud model" });
  type BeforeOptions = {
    seat?: Result<void, HandlerError>;
    cloudRefusal?: HandlerError;
    storedChat?: ReadableStoredChat;
  };
  const before = async (
    cloud: CloudSide,
    runners?: readonly MemberRunner[],
    {
      seat = Result.ok(undefined),
      cloudRefusal,
      storedChat,
    }: BeforeOptions = {},
  ) => {
    const side = deps({}, runners);
    const refused = await refusalBeforeStart(
      {
        ...side.deps,
        session: null,
        readCloud: () => cloud,
        readSeat: async () => await Promise.resolve(seat),
      },
      {
        ...OWNER,
        actionKind: "time-entries.polish-narrative",
        orgAIConfig: null,
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
        cloudRefusal,
        storedChat: storedChat ?? null,
        dataClass: "customer",
        task: "short-text",
      },
    );
    return { refused, reads: side.reads() };
  };

  test("a usable cloud model is enough, so no computer is read", async () => {
    expect(await before({ type: "usable" }, [])).toEqual({
      refused: null,
      reads: 0,
    });
  });

  test("without one the member's computer decides, by its own reason", async () => {
    const noModel: CloudSide = { type: "no_model", refusal };
    expect((await before(noModel)).refused).toBeNull();
    expect((await before(noModel, [])).refused).toMatchObject({
      reason: { type: "not_connected" },
      code: AI_FAILURE_CODES.local_runner_no_computer,
    });
  });

  for (const { why, kept } of [
    { why: "a caller's own reason", kept: { cloudRefusal: refusal } },
    {
      why: "a stored chat that runs on the member's computer",
      kept: { storedChat: THREAD_STORED_CONTENT_SEND_MODE.memberComputer },
    },
  ]) {
    test(`${why} leaves a usable model out of it`, async () => {
      const usable: CloudSide = { type: "usable" };
      expect((await before(usable, undefined, kept)).refused).toBeNull();
      expect((await before(usable, [], kept)).refused).toMatchObject({
        reason: { type: "not_connected" },
        code: AI_FAILURE_CODES.local_runner_no_computer,
      });
      // It takes a model away and admits nobody the settings keep out.
      const noSeat = new HandlerError({ status: 403, message: "No seat" });
      expect(
        await before({ type: "barred", refusal: noSeat }, undefined, kept),
      ).toMatchObject({
        refused: { reason: { type: "barred" }, message: noSeat.message },
        reads: 0,
      });
    });
  }

  test("a stored chat in the cloud is read by a usable model", async () => {
    expect(
      await before({ type: "usable" }, [], {
        storedChat: THREAD_STORED_CONTENT_SEND_MODE.raw,
      }),
    ).toEqual({ refused: null, reads: 0 });
  });

  test("a member barred from AI work is refused, and no computer is read", async () => {
    expect(await before({ type: "barred", refusal })).toMatchObject({
      refused: { reason: { type: "barred" }, message: refusal.message },
      reads: 0,
    });
  });

  test("settings that cannot be read leave the member's seat to decide", async () => {
    const unreadable: CloudSide = { type: "unreadable", refusal };
    expect((await before(unreadable)).refused).toBeNull();
    const noSeat = new HandlerError({ status: 403, message: "No seat" });
    expect(
      await before(unreadable, undefined, { seat: Result.err(noSeat) }),
    ).toMatchObject({
      refused: { reason: { type: "barred" }, message: noSeat.message },
      reads: 0,
    });
  });
});
