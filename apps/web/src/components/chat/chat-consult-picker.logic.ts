import {
  CHAT_CONSULT_CLOUD_PROVIDERS,
  CHAT_CONSULT_LOCAL_HARNESSES,
  CHAT_CONSULT_LOCAL_MODE,
  CHAT_CONSULT_MAX_WORKERS,
  CHAT_CONSULT_MIN_WORKERS,
  type ChatConsultCloudProvider,
  type ChatConsultLocalHarness,
  type ChatConsultLocalMode,
  type ChatConsultRequest,
  type ChatConsultWorkerTarget,
} from "@stll/api-contract/chat-consult";
import type { ChatLocalRunReadiness } from "@stll/api-contract/chat-run-target";

import type { ProviderValue } from "@/components/ai-config-role-models.logic";

export type ConsultLocalCandidate = {
  kind: "local";
  key: string;
  harness: ChatConsultLocalHarness;
  modelId: string;
  label: string;
  desktopId: string;
  provider: ProviderValue;
  target: Extract<ChatConsultWorkerTarget, { kind: "local" }>;
};

export type ConsultCloudCandidate = {
  kind: "cloud";
  key: string;
  provider: ProviderValue;
  modelId: string;
  label: string;
  target: Extract<ChatConsultWorkerTarget, { kind: "cloud" }>;
};

export type ConsultModelCandidate =
  ConsultLocalCandidate | ConsultCloudCandidate;

export const LOCAL_HARNESS_PROVIDER = {
  codex: "openai",
  "claude-code": "anthropic",
  antigravity: "google",
} as const satisfies Record<ChatConsultLocalHarness, ProviderValue>;

export const LOCAL_HARNESS_DISPLAY_NAME = {
  codex: "Codex",
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
} as const satisfies Record<ChatConsultLocalHarness, string>;

const isConsultLocalHarness = (id: string): id is ChatConsultLocalHarness =>
  CHAT_CONSULT_LOCAL_HARNESSES.some((harness) => harness === id);

const isConsultCloudProvider = (
  provider: string,
): provider is ChatConsultCloudProvider =>
  CHAT_CONSULT_CLOUD_PROVIDERS.some((candidate) => candidate === provider);

export const consultTargetKey = (target: ChatConsultWorkerTarget): string =>
  target.kind === "local"
    ? `local:${target.harness}:${target.modelId}`
    : `cloud:${target.provider}:${target.modelId}`;

export const buildLocalConsultCandidates = (
  readiness: ChatLocalRunReadiness | undefined,
): ConsultLocalCandidate[] => {
  if (readiness?.status !== "enabled") {
    return [];
  }
  const seen = new Set<string>();
  const out: ConsultLocalCandidate[] = [];
  for (const runner of readiness.runners) {
    if (!runner.connected) {
      continue;
    }
    for (const harness of runner.harnesses) {
      if (
        harness.state !== "ready" ||
        !isConsultLocalHarness(harness.id) ||
        !harness.capabilities.includes("completion")
      ) {
        continue;
      }
      for (const model of harness.models) {
        // Leave `desktopId` unpinned so the backend can choose the best ready
        // desktop (including attachment capability and usage-limit failover).
        const target: Extract<ChatConsultWorkerTarget, { kind: "local" }> = {
          kind: "local",
          harness: harness.id,
          modelId: model.id,
        };
        const key = consultTargetKey(target);
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        out.push({
          kind: "local",
          key,
          harness: harness.id,
          modelId: model.id,
          label: model.label,
          desktopId: runner.desktopId,
          provider: LOCAL_HARNESS_PROVIDER[harness.id],
          target,
        });
      }
    }
  }
  return out;
};

type CloudModelOptionInput = {
  displayName: string;
  provider: ProviderValue;
  value: string;
};

export const buildCloudConsultCandidates = (
  options: readonly CloudModelOptionInput[] | undefined,
): ConsultCloudCandidate[] => {
  if (options === undefined) {
    return [];
  }
  const seen = new Set<string>();
  const out: ConsultCloudCandidate[] = [];
  for (const option of options) {
    const separatorIndex = option.value.indexOf("::");
    const modelId =
      separatorIndex === -1
        ? option.value
        : option.value.slice(separatorIndex + 2);
    if (modelId.length === 0 || !isConsultCloudProvider(option.provider)) {
      continue;
    }
    const target: Extract<ChatConsultWorkerTarget, { kind: "cloud" }> = {
      kind: "cloud",
      provider: option.provider,
      modelId,
    };
    const key = consultTargetKey(target);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({
      kind: "cloud",
      key,
      provider: option.provider,
      modelId,
      label: option.displayName,
      target,
    });
  }
  return out;
};

export const toggleConsultTarget = (
  current: readonly ChatConsultWorkerTarget[],
  target: ChatConsultWorkerTarget,
): ChatConsultWorkerTarget[] => {
  const key = consultTargetKey(target);
  const exists = current.some((item) => consultTargetKey(item) === key);
  if (exists) {
    return current.filter((item) => consultTargetKey(item) !== key);
  }
  if (current.length >= CHAT_CONSULT_MAX_WORKERS) {
    return [...current];
  }
  return [...current, target];
};

export const isAllLocalConsult = (
  workers: readonly ChatConsultWorkerTarget[],
): boolean =>
  workers.length > 0 && workers.every((worker) => worker.kind === "local");

export type ConsultLinkedFolderOption = {
  id: string;
  name: string;
  desktopId: string;
};

export const canUseLocalConsultTools = (
  readiness: ChatLocalRunReadiness | undefined,
  workers: readonly ChatConsultWorkerTarget[],
): boolean => {
  if (readiness?.status !== "enabled" || !isAllLocalConsult(workers)) {
    return false;
  }
  const connected = readiness.runners.filter((runner) => runner.connected);
  for (const worker of workers) {
    if (worker.kind !== "local") {
      return false;
    }
    const matchingDesktop = connected.some((runner) => {
      if (
        worker.desktopId !== undefined &&
        runner.desktopId !== worker.desktopId
      ) {
        return false;
      }
      return runner.harnesses.some(
        (harness) =>
          harness.id === worker.harness &&
          harness.state === "ready" &&
          harness.approvalModes.includes("plan") &&
          harness.models.some((model) => model.id === worker.modelId),
      );
    });
    if (!matchingDesktop) {
      return false;
    }
  }
  return true;
};

export const buildConsultLinkedFolders = (
  readiness: ChatLocalRunReadiness | undefined,
  workers?: readonly ChatConsultWorkerTarget[],
): ConsultLinkedFolderOption[] => {
  if (readiness?.status !== "enabled") {
    return [];
  }
  const localWorkers =
    workers === undefined
      ? []
      : workers.filter(
          (
            worker,
          ): worker is Extract<ChatConsultWorkerTarget, { kind: "local" }> =>
            worker.kind === "local",
        );
  const seen = new Set<string>();
  const out: ConsultLinkedFolderOption[] = [];
  for (const runner of readiness.runners) {
    if (!runner.connected) {
      continue;
    }
    const runnerSupportsAllSelected =
      localWorkers.length === 0
        ? runner.harnesses.some(
            (harness) =>
              harness.state === "ready" &&
              harness.approvalModes.includes("plan"),
          )
        : localWorkers.every((worker) => {
            if (
              worker.desktopId !== undefined &&
              worker.desktopId !== runner.desktopId
            ) {
              return false;
            }
            return runner.harnesses.some(
              (harness) =>
                harness.id === worker.harness &&
                harness.state === "ready" &&
                harness.approvalModes.includes("plan") &&
                harness.models.some((model) => model.id === worker.modelId),
            );
          });
    if (!runnerSupportsAllSelected) {
      continue;
    }
    for (const folder of runner.linkedFolders) {
      if (folder.state !== "available" || folder.approval !== "approved") {
        continue;
      }
      if (seen.has(folder.id)) {
        continue;
      }
      seen.add(folder.id);
      out.push({
        id: folder.id,
        name: folder.name,
        desktopId: runner.desktopId,
      });
    }
  }
  return out;
};

export const buildConsultRequest = (
  workers: readonly ChatConsultWorkerTarget[],
  options?: {
    localMode?: ChatConsultLocalMode | undefined;
    linkedFolderId?: string | undefined;
  },
): ChatConsultRequest | null => {
  if (
    workers.length < CHAT_CONSULT_MIN_WORKERS ||
    workers.length > CHAT_CONSULT_MAX_WORKERS
  ) {
    return null;
  }
  const hasLocal = workers.some((worker) => worker.kind === "local");
  const useTools =
    hasLocal && options?.localMode === CHAT_CONSULT_LOCAL_MODE.tools;
  // When every selected worker is local, omit `synthesizer` so the server
  // defaults synthesis to the first local model with zero cloud calls.
  return {
    workers: [...workers],
    ...(useTools
      ? {
          localMode: CHAT_CONSULT_LOCAL_MODE.tools,
          ...(options.linkedFolderId === undefined
            ? {}
            : { linkedFolderId: options.linkedFolderId }),
        }
      : {}),
  };
};
