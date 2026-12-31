import { EventType } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import {
  HARNESS_FAILURE_OUTCOME,
  type HarnessFailure,
} from "@stll/agent-engine";
import type { AIErrorKind } from "@stll/api-contract";

import { classifyRunErrorChunk } from "@/api/handlers/chat/stream-chat";
import { harnessChunks } from "@/api/tests/helpers/fake-local-computer";

/** One failure of every type, as a harness adapter reports it. */
const FAILURES = {
  auth_required: { type: "auth_required", message: "Sign in again." },
  usage_limit: {
    type: "usage_limit",
    message: "Limit reached.",
    resetsAt: "2026-10-28T14:00:00.000Z",
  },
  model_at_capacity: {
    type: "model_at_capacity",
    message: "Selected model is at capacity.",
  },
  model_unavailable: {
    type: "model_unavailable",
    message: "The plan does not include this model.",
  },
  provider_error: {
    type: "provider_error",
    message: "Model unavailable.",
    code: "modelNotFound",
  },
  harness_exited: {
    type: "harness_exited",
    message: "The harness stopped.",
    exitCode: 1,
    signal: null,
  },
  protocol_violation: {
    type: "protocol_violation",
    message: "Malformed message.",
  },
  sandbox_unavailable: {
    type: "sandbox_unavailable",
    message: "The sandbox could not start.",
  },
  permissions_changed: {
    type: "permissions_changed",
    message: "The harness stopped keeping to the run's permissions.",
  },
  retry_stalled: {
    type: "retry_stalled",
    message: "The harness kept retrying the provider without progress.",
  },
  request_unanswered: {
    type: "request_unanswered",
    message: "The model provider did not answer for too long.",
  },
  tools_unavailable: {
    type: "tools_unavailable",
    message: "The harness could not connect to the stella MCP server.",
  },
  actions_unchecked: {
    type: "actions_unchecked",
    message: "Auto could not check some actions, so they did not run.",
  },
  network_policy_unavailable: {
    type: "network_policy_unavailable",
    message: "The harness cannot keep to the organization's network limit.",
  },
} as const satisfies {
  [Type in HarnessFailure["type"]]: Extract<HarnessFailure, { type: Type }>;
};

/**
 * The kind, and so the next step, the chat shows for each failure, written
 * out here rather than read from the desktop's mapping.
 */
const EXPECTED = {
  auth_required: "local_runner_needs_login",
  usage_limit: "local_runner_limit_reached",
  model_at_capacity: "provider_unavailable",
  model_unavailable: "local_runner_model_unavailable",
  provider_error: "local_runner_failed",
  harness_exited: "local_runner_failed",
  protocol_violation: "local_runner_failed",
  sandbox_unavailable: "local_runner_permissions_not_kept",
  permissions_changed: "local_runner_permissions_changed",
  retry_stalled: "provider_unavailable",
  request_unanswered: "deadline_exceeded",
  tools_unavailable: "local_runner_tools_unavailable",
  actions_unchecked: "local_runner_actions_unchecked",
  network_policy_unavailable: "local_runner_network_policy_unavailable",
} as const satisfies Record<HarnessFailure["type"], AIErrorKind>;

describe("a local turn's harness failure in the chat", () => {
  test("every harness failure the desktop reports reaches the chat as a kind with a next step, never unknown", async () => {
    // Every failure type, from the runner's own exhaustive record.
    expect(Object.keys(FAILURES).toSorted()).toEqual(
      Object.keys(HARNESS_FAILURE_OUTCOME).toSorted(),
    );
    for (const failure of Object.values(FAILURES)) {
      const chunks = await harnessChunks([{ type: "turn.failed", failure }]);
      const runError = chunks.findLast(
        (chunk) => chunk.type === EventType.RUN_ERROR,
      );
      expect(runError?.type).toBe(EventType.RUN_ERROR);
      if (runError?.type !== EventType.RUN_ERROR) {
        continue;
      }
      const kind = classifyRunErrorChunk(runError);
      expect({ type: failure.type, kind }).toEqual({
        type: failure.type,
        kind: EXPECTED[failure.type],
      });
      expect(kind).not.toBe("unknown");
    }
  });
});
