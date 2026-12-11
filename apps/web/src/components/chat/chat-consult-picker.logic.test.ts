import { describe, expect, test } from "bun:test";

import {
  buildCloudConsultCandidates,
  buildConsultRequest,
  buildLocalConsultCandidates,
  isAllLocalConsult,
  toggleConsultTarget,
} from "@/components/chat/chat-consult-picker.logic";
import {
  setChatConsult,
  takeChatConsult,
} from "@/features/chat/chat-consult-store";
import { toSafeId } from "@/lib/safe-id";

const DESKTOP_ID = "00000000-0000-4000-8000-000000000010";
const THREAD_REF = {
  scope: "global" as const,
  threadId: toSafeId<"chatThread">("00000000-0000-4000-8000-000000000099"),
};

describe("chat-consult-picker.logic", () => {
  test("extracts ready codex and claude-code completion models and ignores offline or non-completion harnesses", () => {
    const candidates = buildLocalConsultCandidates({
      status: "enabled",
      maxApprovals: "auto",
      runners: [
        {
          desktopId: DESKTOP_ID,
          appVersion: "1.0.0",
          connected: true,
          lastSeenAt: "2026-12-11T00:00:00Z",
          linkedFolders: [],
          harnesses: [
            {
              id: "codex",
              state: "ready",
              version: "1.0.0",
              capabilities: ["completion"],
              approvalModes: [],
              models: [
                { id: "gpt-5.4", label: "GPT-5.4", reasoningEfforts: [] },
              ],
            },
            {
              id: "claude-code",
              state: "ready",
              version: "1.0.0",
              capabilities: ["completion"],
              approvalModes: [],
              models: [
                {
                  id: "claude-sonnet-4-6",
                  label: "Claude Sonnet 4.6",
                  reasoningEfforts: [],
                },
              ],
            },
            {
              id: "antigravity",
              state: "ready",
              version: "1.0.0",
              capabilities: ["completion"],
              approvalModes: [],
              models: [
                {
                  id: "gemini-3-pro",
                  label: "Gemini 3 Pro",
                  reasoningEfforts: [],
                },
              ],
            },
            {
              id: "opencode",
              state: "ready",
              version: "1.0.0",
              capabilities: ["approvals"],
              approvalModes: [],
              models: [
                {
                  id: "ignored-no-completion",
                  label: "Ignored No Completion",
                  reasoningEfforts: [],
                },
              ],
            },
          ],
        },
        {
          desktopId: "00000000-0000-4000-8000-000000000011",
          appVersion: "1.0.0",
          connected: false,
          lastSeenAt: "2026-12-11T00:00:00Z",
          linkedFolders: [],
          harnesses: [
            {
              id: "codex",
              state: "ready",
              version: "1.0.0",
              capabilities: ["completion"],
              approvalModes: [],
              models: [
                {
                  id: "offline-model",
                  label: "Offline Model",
                  reasoningEfforts: [],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(candidates).toHaveLength(3);
    expect(candidates.map((c) => `${c.harness}:${c.modelId}`)).toEqual([
      "codex:gpt-5.4",
      "claude-code:claude-sonnet-4-6",
      "antigravity:gemini-3-pro",
    ]);
  });

  test("builds 100% local-only consult request with 2 local targets and zero cloud synthesizer", () => {
    const codex = {
      kind: "local" as const,
      harness: "codex" as const,
      modelId: "gpt-5.4",
      desktopId: DESKTOP_ID,
    };
    const claude = {
      kind: "local" as const,
      harness: "claude-code" as const,
      modelId: "claude-sonnet-4-6",
      desktopId: DESKTOP_ID,
    };

    const one = toggleConsultTarget([], codex);
    expect(buildConsultRequest(one)).toBeNull();

    const two = toggleConsultTarget(one, claude);
    expect(isAllLocalConsult(two)).toBe(true);
    expect(buildConsultRequest(two)).toEqual({
      workers: [codex, claude],
    });
  });

  test("caps selection at 4 targets and supports cloud candidates", () => {
    const cloud = buildCloudConsultCandidates([
      {
        displayName: "Claude",
        provider: "anthropic",
        value: "anthropic::claude-sonnet-4-6",
      },
      { displayName: "GPT", provider: "openai", value: "openai::gpt-5.4" },
      {
        displayName: "Gemini",
        provider: "google",
        value: "google::gemini-2.5-pro",
      },
      {
        displayName: "Mistral",
        provider: "mistral",
        value: "mistral::mistral-large",
      },
      {
        displayName: "Extra",
        provider: "openai",
        value: "openai::gpt-5.4-mini",
      },
    ]);

    expect(cloud).toHaveLength(5);
    let selected = toggleConsultTarget([], cloud[0]!.target);
    selected = toggleConsultTarget(selected, cloud[1]!.target);
    selected = toggleConsultTarget(selected, cloud[2]!.target);
    selected = toggleConsultTarget(selected, cloud[3]!.target);
    selected = toggleConsultTarget(selected, cloud[4]!.target);
    expect(selected).toHaveLength(4);
    expect(isAllLocalConsult(selected)).toBe(false);
  });

  test("chat-consult-store is strictly one-shot via takeChatConsult", () => {
    const request = {
      workers: [
        {
          kind: "local" as const,
          harness: "codex" as const,
          modelId: "gpt-5.4",
        },
        {
          kind: "local" as const,
          harness: "claude-code" as const,
          modelId: "claude-sonnet-4-6",
        },
      ],
    };

    setChatConsult(THREAD_REF, request);
    expect(takeChatConsult(THREAD_REF)).toEqual(request);
    expect(takeChatConsult(THREAD_REF)).toBeNull();
  });
});
