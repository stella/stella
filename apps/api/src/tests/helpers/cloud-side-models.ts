import type { CloudSideModels } from "@/api/handlers/chat/turn-place";
import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * stella's models for the work beside a cloud turn under these settings, for
 * a test of that work alone: a send gets them from the turn its budget
 * admitted (`decideChatTurnPlace`), which such a test does not run.
 */
export const cloudSideModelsOf = (
  settings: Readonly<OrgSettingsForAuth>,
): CloudSideModels =>
  asTestRaw<CloudSideModels>({
    type: "available",
    models: aiWorkSettings(settings),
    modelId: undefined,
  });
