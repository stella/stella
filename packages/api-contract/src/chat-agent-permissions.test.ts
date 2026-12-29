import { describe, expect, test } from "bun:test";

import {
  agentPermissionSubjectOf,
  type ChatAgentPermissionSubject,
  NO_RUN_AGENT_PERMISSIONS,
  storedAgentPermissionSubject,
} from "./chat-agent-permission-subject";
import {
  agentPermissionLimitOf,
  runAgentPermissionsOf,
} from "./chat-agent-permissions";
import {
  CHAT_LOCAL_RUN_APPROVAL_CEILINGS,
  CHAT_LOCAL_RUN_HARNESSES,
  type ChatLocalRunHarness,
  type ChatLocalRunWebSearch,
  localRunWebSearch,
} from "./chat-run-target";
import {
  DESKTOP_RUNNER_CAPABILITIES,
  understoodAgentPermissions,
} from "./desktop-runner";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  type DesktopRunnerApprovalMode,
} from "./desktop-runner-stored";
import { LOCAL_RUN_NETWORK_MODES } from "./local-run-network";

const WEB_SEARCH: ChatAgentPermissionSubject = { type: "web_search" };

/** How web search runs with nothing stored, and at Ask once it is allowed. */
const EXPECTED: Record<
  ChatLocalRunHarness,
  Record<DesktopRunnerApprovalMode, ChatLocalRunWebSearch> & {
    allowed: ChatLocalRunWebSearch;
  }
> = {
  codex: {
    plan: "off",
    ask: "off",
    auto: "unasked",
    full_auto: "unasked",
    allowed: "unasked",
  },
  "claude-code": {
    plan: "asks",
    ask: "asks",
    auto: "unasked",
    full_auto: "unasked",
    allowed: "unasked",
  },
  antigravity: {
    plan: "off",
    ask: "asks",
    auto: "unasked",
    full_auto: "off",
    allowed: "unasked",
  },
};

describe("a run's web search", () => {
  test("follows the level, and the member's permission at Ask alone, within every limit", () => {
    let checked = 0;
    for (const harness of CHAT_LOCAL_RUN_HARNESSES) {
      for (const approvals of DESKTOP_RUNNER_APPROVAL_MODES) {
        for (const maxApprovals of CHAT_LOCAL_RUN_APPROVAL_CEILINGS) {
          for (const network of LOCAL_RUN_NETWORK_MODES) {
            for (const stored of [null, ...CHAT_LOCAL_RUN_HARNESSES]) {
              for (const capabilities of [[], DESKTOP_RUNNER_CAPABILITIES]) {
                const { granted, offered } = runAgentPermissionsOf({
                  harness,
                  limit: agentPermissionLimitOf({ maxApprovals, network }),
                  permissions:
                    stored === null
                      ? []
                      : [{ harness: stored, subject: WEB_SEARCH }],
                  understood: understoodAgentPermissions(capabilities),
                });
                const applies =
                  capabilities.length > 0 &&
                  maxApprovals !== "ask" &&
                  network === "open";
                const allowed =
                  applies && stored === harness && approvals === "ask";
                expect({
                  search: localRunWebSearch({
                    approvals,
                    granted,
                    harness,
                    network,
                  }),
                  offered,
                }).toEqual({
                  search: EXPECTED[harness][allowed ? "allowed" : approvals],
                  offered: applies ? ["web_search"] : [],
                });
                checked += 1;
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(3 * 4 * 3 * 4 * 4 * 2);
  });

  test("a permission a run should not carry changes nothing on a limited network", () => {
    for (const network of LOCAL_RUN_NETWORK_MODES) {
      expect(
        localRunWebSearch({
          approvals: "ask",
          granted: [WEB_SEARCH],
          harness: "claude-code",
          network,
        }),
      ).toBe(network === "open" ? "unasked" : "asks");
    }
  });
});

describe("the organization's limit on standing permissions", () => {
  test("is named, the approval limit first", () => {
    expect(
      agentPermissionLimitOf({ maxApprovals: "auto", network: "open" }),
    ).toBe("none");
    expect(
      agentPermissionLimitOf({ maxApprovals: "ask", network: "closed" }),
    ).toBe("approvals");
    expect(
      agentPermissionLimitOf({ maxApprovals: "full_auto", network: "ask" }),
    ).toBe("network");
  });

  test("leaves a run nothing granted and nothing offered", () => {
    for (const limit of ["approvals", "network"] as const) {
      expect(
        runAgentPermissionsOf({
          harness: "antigravity",
          limit,
          permissions: [{ harness: "antigravity", subject: WEB_SEARCH }],
          understood: ["web_search"],
        }),
      ).toEqual(NO_RUN_AGENT_PERMISSIONS);
    }
  });
});

test("a subject reads back from its stored columns", () => {
  expect(
    agentPermissionSubjectOf(storedAgentPermissionSubject(WEB_SEARCH)),
  ).toEqual(WEB_SEARCH);
});
