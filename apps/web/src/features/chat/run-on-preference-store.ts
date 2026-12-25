import * as v from "valibot";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_KIND,
  type ChatLastRunOn,
  chatLastRunOnOf,
  chatLocalRunTargetSchema,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE } from "@stll/api-contract/desktop-runner";

import { browserStateStorage } from "@/lib/account/browser-storage";
import {
  followStorageOwner,
  userScopedStateStorage,
} from "@/lib/account/user-scoped-storage";

/** Longer than any organization id: such a key names none. */
const ORGANIZATION_ID_MAX_LENGTH = 64;

/**
 * Where the member last chose to run turns: stella cloud, or a harness,
 * model and reasoning effort on their computer. Never how much a run may do
 * without asking, nor the folder it works in: both belong to one chat, and
 * a new chat starts in its own folder with the default permission. A choice
 * stored with no effort reads as the harness's own.
 */
const runOnPreferenceSchema = v.variant("kind", [
  v.strictObject({ kind: v.literal(CHAT_RUN_TARGET_KIND.cloud) }),
  v.omit(chatLocalRunTargetSchema, ["approvals", "folder"]),
]);
type RunOnPreference = v.InferOutput<typeof runOnPreferenceSchema>;

type PersistedRunOnPreference = {
  /** The member's last Run on choice in each organization they chat in. */
  byOrganization: Record<string, RunOnPreference>;
};

type ChatRunOnPreferenceStore = PersistedRunOnPreference & {
  remember: (organizationId: string, target: ChatRunTarget) => void;
};

/** Typed `unknown` on purpose: it reads stored JSON. */
const readPersistedState = (persisted: unknown): PersistedRunOnPreference => {
  if (
    typeof persisted !== "object" ||
    persisted === null ||
    !("byOrganization" in persisted) ||
    typeof persisted.byOrganization !== "object" ||
    persisted.byOrganization === null
  ) {
    return { byOrganization: {} };
  }
  return {
    byOrganization: Object.fromEntries(
      Object.entries(persisted.byOrganization).flatMap(
        ([organizationId, preference]) => {
          const parsed = v.safeParse(runOnPreferenceSchema, preference);
          return organizationId.length <= ORGANIZATION_ID_MAX_LENGTH &&
            parsed.success
            ? [[organizationId, parsed.output]]
            : [];
        },
      ),
    ),
  };
};

/**
 * What of a chosen target is remembered: where it runs, its model and
 * reasoning effort, not its permission or folder.
 */
const preferenceOf = (target: ChatRunTarget): RunOnPreference =>
  target.kind === "local"
    ? {
        kind: target.kind,
        harness: target.harness,
        model: target.model,
        reasoningEffort: target.reasoningEffort,
      }
    : { kind: CHAT_RUN_TARGET_KIND.cloud };

/**
 * The member's last Run on choice, per organization, which a new chat starts
 * from. Kept in the browser for this member alone, as the web-search default
 * is; each chat stores its own choice on its row, and this only seeds a chat
 * that has none.
 */
export const useChatRunOnPreferenceStore = create<ChatRunOnPreferenceStore>()(
  persist(
    (set) => ({
      byOrganization: {},
      remember: (organizationId, target) => {
        set((state) => ({
          byOrganization: {
            ...state.byOrganization,
            [organizationId]: preferenceOf(target),
          },
        }));
      },
    }),
    {
      name: "stella.chat.runOnPreference",
      storage: createJSONStorage(() =>
        userScopedStateStorage(browserStateStorage("local")),
      ),
      partialize: ({ byOrganization }) => ({ byOrganization }),
      version: 1,
      migrate: (persisted) => readPersistedState(persisted),
      merge: (persisted, current) => ({
        ...current,
        ...readPersistedState(persisted),
      }),
    },
  ),
);

followStorageOwner(useChatRunOnPreferenceStore);

/**
 * Where a new chat in the organization starts, if the member chose before:
 * on their computer with the model and effort chosen last, but always with
 * the default permission, never one granted to an earlier chat.
 */
export const rememberedRunTarget = (
  organizationId: string,
): ChatRunTarget | undefined => {
  const preference =
    useChatRunOnPreferenceStore.getState().byOrganization[organizationId];
  if (preference === undefined) {
    return undefined;
  }
  return preference.kind === CHAT_RUN_TARGET_KIND.local
    ? { ...preference, approvals: DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE }
    : CHAT_CLOUD_RUN_TARGET;
};

/** Remember where `target` runs as the member's last Run on choice. */
export const rememberRunTarget = (
  organizationId: string,
  target: ChatRunTarget,
): void => {
  useChatRunOnPreferenceStore.getState().remember(organizationId, target);
};

/** The same choice as a new chat's read hands it to the server, which decides. */
export const lastRunOnQuery = (organizationId: string): ChatLastRunOn => {
  const preference =
    useChatRunOnPreferenceStore.getState().byOrganization[organizationId];
  return preference === undefined ? {} : chatLastRunOnOf(preference);
};
