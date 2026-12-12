import { describe, expect, test } from "bun:test";

import {
  buildCloudConsultCandidates,
  buildConsultLinkedFolders,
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
              id: "codex",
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

  test("buildConsultLinkedFolders filters to connected available approved folders and buildConsultRequest attaches tools mode", () => {
    const FOLDER_OK = "00000000-0000-4000-8000-000000000021";
    const FOLDER_DENIED = "00000000-0000-4000-8000-000000000022";
    const folders = buildConsultLinkedFolders({
      status: "enabled",
      maxApprovals: "ask",
      runners: [
        {
          desktopId: DESKTOP_ID,
          appVersion: "1.0.0",
          connected: true,
          lastSeenAt: "2026-12-11T00:00:00Z",
          harnesses: [
            {
              id: "claude-code",
              state: "ready",
              version: "1.0.0",
              capabilities: ["completion"],
              approvalModes: ["plan"],
              models: [
                {
                  id: "claude-sonnet-4-6",
                  label: "Claude Sonnet 4.6",
                  reasoningEfforts: [],
                },
              ],
            },
          ],
          linkedFolders: [
            {
              id: FOLDER_OK,
              name: "Matter Docs",
              state: "available",
              approval: "approved",
            },
            {
              id: FOLDER_DENIED,
              name: "Unapproved",
              state: "available",
              approval: "pending",
            },
          ],
        },
      ],
    });
    expect(folders).toEqual([
      { id: FOLDER_OK, name: "Matter Docs", desktopId: DESKTOP_ID },
    ]);

    const req = buildConsultRequest(
      [
        { kind: "local", harness: "codex", modelId: "gpt-5.4" },
        {
          kind: "local",
          harness: "claude-code",
          modelId: "claude-sonnet-4-6",
        },
      ],
      { localMode: "tools", linkedFolderId: FOLDER_OK },
    );
    expect(req).toEqual({
      workers: [
        { kind: "local", harness: "codex", modelId: "gpt-5.4" },
        {
          kind: "local",
          harness: "claude-code",
          modelId: "claude-sonnet-4-6",
        },
      ],
      localMode: "tools",
      linkedFolderId: FOLDER_OK,
    });
  });

  test("local candidates stay unpinned across multiple desktops and folders require all selected workers", () => {
    const DESKTOP_2 = "00000000-0000-4000-8000-000000000022";
    const FOLDER_D1 = "00000000-0000-4000-8000-0000000000f1";
    const FOLDER_D2 = "00000000-0000-4000-8000-0000000000f2";
    const readiness = {
      status: "enabled" as const,
      maxApprovals: "auto" as const,
      runners: [
        {
          desktopId: DESKTOP_ID,
          appVersion: "1.0.0",
          connected: true,
          lastSeenAt: "2026-12-11T00:00:00Z",
          harnesses: [
            {
              id: "claude-code" as const,
              state: "ready" as const,
              version: "1.0.0",
              capabilities: ["completion" as const],
              approvalModes: ["plan" as const],
              models: [
                {
                  id: "claude-sonnet-4-6",
                  label: "Claude Sonnet 4.6",
                  reasoningEfforts: [],
                },
              ],
            },
            {
              id: "codex" as const,
              state: "ready" as const,
              version: "1.0.0",
              capabilities: ["completion" as const],
              approvalModes: ["plan" as const],
              models: [
                { id: "gpt-5.4", label: "GPT-5.4", reasoningEfforts: [] },
              ],
            },
          ],
          linkedFolders: [
            {
              id: FOLDER_D1,
              name: "Both Harnesses Folder",
              state: "available" as const,
              approval: "approved" as const,
            },
          ],
        },
        {
          desktopId: DESKTOP_2,
          appVersion: "1.0.0",
          connected: true,
          lastSeenAt: "2026-12-11T00:00:00Z",
          harnesses: [
            {
              id: "claude-code" as const,
              state: "ready" as const,
              version: "1.0.0",
              capabilities: ["completion" as const],
              approvalModes: ["plan" as const],
              models: [
                {
                  id: "claude-sonnet-4-6",
                  label: "Claude Sonnet 4.6",
                  reasoningEfforts: [],
                },
              ],
            },
          ],
          linkedFolders: [
            {
              id: FOLDER_D2,
              name: "Claude Only Folder",
              state: "available" as const,
              approval: "approved" as const,
            },
          ],
        },
      ],
    };

    const candidates = buildLocalConsultCandidates(readiness);
    // Targets omit desktopId so the backend can route and fail over across desktops.
    for (const candidate of candidates) {
      expect(candidate.target.desktopId).toBeUndefined();
    }

    const bothWorkers = candidates.map((c) => c.target);
    const folders = buildConsultLinkedFolders(readiness, bothWorkers);
    // Only Desktop 1 can run both selected workers in plan mode.
    expect(folders).toEqual([
      { id: FOLDER_D1, name: "Both Harnesses Folder", desktopId: DESKTOP_ID },
    ]);
  });
});
