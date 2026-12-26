import { panic, Result } from "better-result";
import { expect, test } from "bun:test";

import {
  CHAT_LOCAL_RUN_APPROVAL_CEILINGS,
  chatCloudRunTarget,
  type ChatLocalRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  type DesktopRunnerApprovalMode,
} from "@stll/api-contract/desktop-runner";

import {
  type ContinuedTurn,
  turnRunLevel,
  turnRunTarget,
} from "@/api/lib/chat/run-target";

const LEVELS = DESKTOP_RUNNER_APPROVAL_MODES;

const onComputer = (
  approvals: DesktopRunnerApprovalMode,
): ChatLocalRunTarget => ({
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals,
  reasoningEffort: null,
});

const lowest = (...levels: DesktopRunnerApprovalMode[]) =>
  LEVELS.find((level) => levels.includes(level)) ?? panic("No level given");

/** A new turn, and a stored one at every level or none. */
const TURNS: (ContinuedTurn | null)[] = [
  null,
  { placed: null },
  ...LEVELS.map((placed) => ({ placed })),
];

const CASES = [chatCloudRunTarget, onComputer].flatMap((at) =>
  LEVELS.flatMap((requested) =>
    [chatCloudRunTarget, onComputer].flatMap((chatAt) =>
      LEVELS.flatMap((chatLevel) =>
        CHAT_LOCAL_RUN_APPROVAL_CEILINGS.flatMap((limit) =>
          TURNS.map((continued) => ({
            chat: chatAt(chatLevel),
            continued,
            limit,
            requested: at(requested),
          })),
        ),
      ),
    ),
  ),
);

/** The least of everything that bounds the turn. */
const boundOf = ({
  chat,
  continued,
  limit,
  requested,
}: (typeof CASES)[number]) =>
  lowest(
    requested.approvals,
    limit,
    ...(continued === null ? [] : [continued.placed ?? "ask"]),
    ...(continued !== null && chat.kind === requested.kind
      ? [chat.approvals]
      : []),
  );

const levelOf = async (
  { chat, continued, limit }: (typeof CASES)[number],
  target: ChatRunTarget,
) =>
  (
    await turnRunLevel({
      readApprovalCeiling: async () => await Promise.resolve(Result.ok(limit)),
      target,
      turn:
        continued === null
          ? { type: "new" }
          : { type: "continued", turn: continued, chat },
    })
  ).unwrap();

test("a turn runs at the lowest of the level asked for, the limit, and, when it goes on, its stored level and its chat's", async () => {
  for (const input of CASES) {
    expect(await levelOf(input, input.requested)).toBe(boundOf(input));
  }
});

test("a send is prepared at the level its claim takes the turn at, or above the limit, which refuses it", async () => {
  for (const input of CASES) {
    const { chat, continued, limit, requested } = input;
    const { runTarget } = (
      await turnRunTarget({
        continued,
        readApprovalCeiling: async () =>
          await Promise.resolve(Result.ok(limit)),
        send: { runTarget: requested },
        thread: chat,
      })
    ).unwrap();

    const claimed = await levelOf(input, runTarget);

    expect(claimed).toBe(boundOf(input));
    expect(
      runTarget.approvals === claimed || claimed === limit,
      JSON.stringify(input),
    ).toBe(true);
  }
});

test("a send that names no target is prepared at the level its claim takes the turn at", async () => {
  for (const input of CASES) {
    const { chat, continued, limit } = input;
    const { runTarget } = (
      await turnRunTarget({
        continued,
        readApprovalCeiling: async () =>
          await Promise.resolve(Result.ok(limit)),
        send: {},
        thread: chat,
      })
    ).unwrap();

    expect(await levelOf(input, runTarget)).toBe(runTarget.approvals);
  }
});
