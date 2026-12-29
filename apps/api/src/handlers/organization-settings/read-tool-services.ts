import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { projectionPayload } from "@/api/lib/projection-totality";
import { loadToolServiceRow } from "@/api/lib/web-search/load-org-keys";
import { webSearchDeployConfigFromEnv } from "@/api/lib/web-search/select-provider";
import {
  toolServiceSettings,
  toolServiceSettingsSchema,
} from "@/api/lib/web-search/tool-services/settings";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
} satisfies HandlerConfig;

const readToolServices = createSafeRootHandler(
  config,
  async function* ({ safeDb, session }) {
    const id = session.activeOrganizationId;
    const saved = yield* Result.await(
      safeDb(async (tx) => await loadToolServiceRow(tx, id)),
    );
    const settings = await toolServiceSettings(
      webSearchDeployConfigFromEnv(),
      saved,
      id,
    );
    return Result.ok(projectionPayload(toolServiceSettingsSchema, settings));
  },
);
export default readToolServices;
