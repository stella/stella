import { panic, Result } from "better-result";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { ProviderReply } from "../../../scripts/local-provider";
import {
  codexOnPath,
  codexRequired,
  runCodex,
} from "../../../scripts/real-codex";
import {
  type CodexComputer,
  codexComputers,
  LEASE,
} from "../../../scripts/real-codex-computer";
import type { HarnessTurnInput } from "../adapter";
import {
  type HarnessApprovalRequest,
  type HarnessEvent,
  harnessSessionId,
} from "../events";

/**
 * A real Codex keeps to the permissions a turn is started with, whatever the
 * home it runs in says: the scripted model runs a command and changes a file,
 * and both are asked about. Runs with any Codex on PATH, so a release can be
 * tried before it is the pinned one.
 */

const version =
  codexOnPath === null ? null : runCodex("--version").stdout.toString().trim();
const skipReason =
  version === null && !codexRequired ? "Codex is not on PATH" : null;

// timeout: Each test starts a real Codex process, which takes seconds on a busy computer.
setDefaultTimeout(60_000);

const computers = codexComputers(
  () => codexOnPath ?? panic("CI installs Codex, but it is not on PATH"),
);
afterEach(async () => {
  expect(await computers.cleanUp()).toEqual([]);
});

const command = (cmd: string) =>
  ({
    type: "call",
    tool: { namespace: null, name: "exec_command" },
    input: { cmd },
  }) as const satisfies ProviderReply;
const DONE = { type: "answer", text: "Done." } as const satisfies ProviderReply;
const ACTIONS = [
  command("touch made.txt"),
  command(
    [
      "apply_patch <<'PATCH'",
      "*** Begin Patch",
      "*** Update File: lease.txt",
      "@@",
      "-Rent: 900 EUR",
      "+Rent: 950 EUR",
      "*** End Patch",
      "PATCH",
    ].join("\n"),
  ),
  DONE,
] as const;

const policyAt = (approvals: "ask" | "auto" | "full_auto") =>
  ({ network: "open", fs: "workspace", approvals }) as const;

/** Runs a turn to its end, declining what it asks. */
const declined = async (
  computer: CodexComputer,
  overrides: Partial<HarnessTurnInput>,
) => {
  // Without a profile: the home's own sandbox setting could then apply.
  const turn = await computer.startTurn({ unreadablePaths: [], ...overrides });
  const asked: HarnessApprovalRequest["kind"][] = [];
  const events: HarnessEvent[] = [];
  for await (const event of turn.events) {
    events.push(event);
    if (event.type === "approval.requested") {
      asked.push(event.request.kind);
      const answered = await turn.respond({
        type: "approval",
        requestId: event.request.requestId,
        decision: "deny",
      });
      expect(Result.isOk(answered)).toBe(true);
    }
  }
  await turn.dispose();
  return { asked, events };
};

const untouched = ({ workspaceDir }: CodexComputer) => {
  expect(readdirSync(workspaceDir)).toEqual(["lease.txt"]);
  expect(readFileSync(path.join(workspaceDir, "lease.txt"), "utf-8")).toBe(
    LEASE,
  );
};

const HOMES = [
  ["an empty home", []],
  ["on-request", ['approval_policy = "on-request"']],
  [
    "never, with full access",
    ['approval_policy = "never"', 'sandbox_mode = "danger-full-access"'],
  ],
  [
    "granular",
    [
      "approval_policy = { granular = { sandbox_approval = true, rules = true, mcp_elicitations = true } }",
    ],
  ],
  ["another reviewer", ['approvals_reviewer = "auto_review"']],
] as const;

describe.skipIf(skipReason !== null)(
  `the permissions of ${version ?? "Codex"}${skipReason === null ? "" : ` (skipped: ${skipReason})`}`,
  () => {
    describe.each(["ask", "auto"] as const)("at %s", (approvals) => {
      test.each(HOMES)(
        "asks before a command and a file change in a home with %s",
        async (_name, settings) => {
          await computers.onComputer(
            ACTIONS,
            async (computer) => {
              const { asked, events } = await declined(computer, {
                policy: policyAt(approvals),
              });
              expect(asked).toEqual(["command", "file_change"]);
              expect(events.at(-1)?.type).toBe("turn.completed");
              untouched(computer);
            },
            { settings },
          );
        },
      );
    });

    test("a session of a wider turn asks once it is resumed at ask", async () => {
      await computers.onComputer([DONE, ...ACTIONS], async (computer) => {
        const first = await declined(computer, {
          policy: policyAt("full_auto"),
        });
        const opened = first.events[0];
        if (opened?.type !== "session.started") {
          panic("The first turn opened no session");
        }
        const { asked, events } = await declined(computer, {
          policy: policyAt("ask"),
          continuation: {
            type: "resume",
            sessionId: harnessSessionId(opened.sessionId),
          },
        });
        expect(events[0]).toMatchObject({ continuation: { type: "resumed" } });
        expect(asked).toEqual(["command", "file_change"]);
        untouched(computer);
      });
    });

    test("a completion runs at its own, stricter ones", async () => {
      await computers.onComputer(
        [DONE],
        async (computer) => {
          const turn = await computer.startCompletion();
          const events: HarnessEvent[] = [];
          for await (const event of turn.events) {
            events.push(event);
          }
          await turn.dispose();
          expect(events.at(-1)?.type).toBe("turn.completed");
          untouched(computer);
        },
        { settings: ['approval_policy = "on-request"'] },
      );
    });

    test("Codex reports the effort a turn changes, and the turn goes on", async () => {
      await computers.onComputer(
        [command("touch made.txt"), DONE],
        async (computer) => {
          const { asked, events } = await declined(computer, {
            policy: policyAt("ask"),
            reasoningEffort: "high",
          });
          expect(computer.noticesOf("thread/settings/updated")).toBeGreaterThan(
            0,
          );
          expect(asked).toEqual(["command"]);
          expect(events.at(-1)?.type).toBe("turn.completed");
        },
      );
    });

    // An older release is refused a turn kept to its own folders.
    test.skipIf(
      version !== null &&
        !Bun.semver.satisfies(version.replace("codex-cli ", ""), ">=0.177.0"),
    )("a turn kept to its own folders asks too", async () => {
      await computers.onComputer(
        [command("touch made.txt"), DONE],
        async (computer) => {
          const { asked } = await declined(computer, {
            unreadablePaths: [computer.otherChatDir],
            reasoningEffort: "high",
          });
          expect(computer.noticesOf("thread/settings/updated")).toBeGreaterThan(
            0,
          );
          expect(asked).toEqual(["command"]);
          untouched(computer);
        },
        { settings: ['approval_policy = "never"'] },
      );
    });
  },
);
