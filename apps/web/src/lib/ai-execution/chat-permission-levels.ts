import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";

import type { TranslationKey } from "@/i18n/types";

/**
 * What each permission level is called, on a computer and on stella's models,
 * in the menu that picks it and in every text that tells the member to.
 */
export const CHAT_PERMISSION_LEVEL_LABEL_KEYS = {
  plan: "chat.localRun.permissionPlan",
  ask: "common.ask",
  auto: "chat.modelSelector.autoLabel",
  full_auto: "chat.localRun.permissionFullAuto",
} as const satisfies Record<DesktopRunnerApprovalMode, TranslationKey>;
