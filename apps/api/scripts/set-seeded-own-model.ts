import * as v from "valibot";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { organizationSettings } from "@/api/db/schema";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { encryptAIConfig } from "@/api/lib/ai-config-crypto";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { openMaintenanceDb } from "@/api/lib/db/maintenance-db";
import { requireLocalDevOpen } from "@/api/runtime-mode";

import { DEFAULT_ORG_ID } from "./seed-utils";

// Gives the seeded organization a cloud model of its own, or takes it away, so
// a browser test can show where chats start with and without one. Settings ask
// the server before they save one; this one's host never resolves, so nothing
// a chat sends reaches anybody.
requireLocalDevOpen("Setting the seeded organization's own model");

const MODEL_ID = "own-model";
const OWN_MODEL: OrgAIConfig = {
  providers: [
    {
      provider: "openai_compatible",
      baseURL: "https://own-model.invalid/v1",
      models: [
        {
          id: MODEL_ID,
          toolCalling: "supported",
          replyStart: "answer",
          contextWindowTokens: 128_000,
        },
      ],
    },
  ],
  overrideModels: {
    chat: { provider: "openai_compatible", modelId: MODEL_ID },
  },
  decision: null,
};

await runScriptWithErrorOutput(async () => {
  const wanted = v.parse(v.picklist(["set", "unset"]), process.argv.at(2));
  const organizationId = toSafeId<"organization">(DEFAULT_ORG_ID);
  const stored =
    wanted === "set"
      ? await encryptAIConfig(organizationId, OWN_MODEL)
      : { ciphertext: null, iv: null };
  const aiConfig = {
    aiConfigEncrypted: stored.ciphertext,
    aiConfigIv: stored.iv,
  };
  const db = openMaintenanceDb({ readOnly: false });
  await withAggregateTransaction(db, async (tx) => {
    await tx
      .insert(organizationSettings)
      .values({
        id: createSafeId<"organizationSettings">(),
        organizationId,
        ...aiConfig,
      })
      .onConflictDoUpdate({
        target: organizationSettings.organizationId,
        set: aiConfig,
      });
  });
});
// Open database connections would keep the process alive.
process.exit();
