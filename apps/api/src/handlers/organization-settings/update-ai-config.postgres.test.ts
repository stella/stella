import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";

import { organizationSettings } from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { aiConfigRevision } from "@/api/handlers/organization-settings/ai-config-revision";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { decryptAIConfig, encryptAIConfig } from "@/api/lib/ai-config-crypto";
import * as outbound from "@/api/lib/auth/authorized-outbound-fetch";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { withContendingWriters } from "@/api/tests/helpers/contending-writers";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

import deleteAIConfig from "./delete-ai-config";
import updateAIConfig from "./update-ai-config";

const GOOGLE = { provider: "google", apiKey: "google-key" } as const;
const OPENAI = { provider: "openai", apiKey: "openai-key" } as const;
const ANTHROPIC = { provider: "anthropic", apiKey: "anthropic-key" } as const;

const encrypted = async (
  organizationId: SafeId<"organization">,
  providers: readonly OrgAIConfig["providers"][number][],
) => {
  const { ciphertext, iv } = await encryptAIConfig(organizationId, {
    providers: [...providers],
    overrideModels: null,
    decision: null,
  });
  return { aiConfigEncrypted: ciphertext, aiConfigIv: iv };
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "AI configuration changes under contention",
  () => {
    test.each([
      {
        change: "save",
        first: "save",
        before: "one stored key",
        stored: [GOOGLE],
      },
      { change: "save", first: "save", before: "nothing stored", stored: null },
      {
        change: "save",
        first: "removal",
        before: "one stored key",
        stored: [GOOGLE],
      },
      {
        change: "removal",
        first: "save",
        before: "one stored key",
        stored: [GOOGLE],
      },
    ] as const)(
      "a $change that waited for a $first is refused and overwrites nothing ($before)",
      async ({ change, first, stored }) => {
        const databaseUrl =
          process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
        const probe = spyOn(
          outbound,
          "safeOutboundFetchBytes",
        ).mockImplementation(
          async () =>
            await Promise.resolve(
              Result.ok({
                body: new TextEncoder().encode('{"data":[]}').buffer,
                headers: new Headers(),
                ok: true,
                status: 200,
              }),
            ),
        );
        try {
          await withContendingWriters(
            databaseUrl,
            async ({ holder, waiter, observer, race }) => {
              const fixture = await seedMemberBillingScaling(observer.db, 1);
              const { organizationId, actorUserId } = fixture;
              try {
                const base =
                  stored === null
                    ? null
                    : await encrypted(organizationId, stored);
                if (base !== null) {
                  await observer.db.insert(organizationSettings).values({
                    id: createSafeId<"organizationSettings">(),
                    organizationId,
                    ...base,
                  });
                }
                const winners = [...(stored ?? []), OPENAI];
                const winning =
                  first === "save"
                    ? await encrypted(organizationId, winners)
                    : { aiConfigEncrypted: null, aiConfigIv: null };
                const revision = aiConfigRevision(base?.aiConfigIv);
                const context = {
                  audit: auditRecorderDouble(),
                  scopedDb: NO_DB,
                  session: { activeOrganizationId: organizationId },
                  user: { id: actorUserId },
                  safeDb: createSafeDb(
                    markRlsDatabase(waiter.db),
                    [],
                    organizationId,
                    actorUserId,
                  ),
                };
                const refused = await race(async ({ block }) => {
                  await holder.db.transaction(async (tx) => {
                    await tx
                      .insert(organizationSettings)
                      .values({
                        id: createSafeId<"organizationSettings">(),
                        organizationId,
                        ...winning,
                      })
                      .onConflictDoUpdate({
                        target: organizationSettings.organizationId,
                        set: winning,
                      });
                    // It reads the old state, then waits for this transaction.
                    await block(
                      async () =>
                        await (change === "save"
                          ? updateAIConfig.handler(
                              createTestHandlerContext<
                                Parameters<typeof updateAIConfig.handler>[0]
                              >({
                                ...context,
                                body: {
                                  revision,
                                  providers: [...(stored ?? []), ANTHROPIC],
                                },
                              }),
                            )
                          : deleteAIConfig.handler(
                              createTestHandlerContext<
                                Parameters<typeof deleteAIConfig.handler>[0]
                              >({ ...context, body: { revision } }),
                            )),
                    );
                  });
                });
                expect(refused).toMatchObject({
                  code: 409,
                  response: { code: API_VERSION_CONFLICT_ERROR_CODE },
                });

                const [row] = await observer.db
                  .select({
                    ciphertext: organizationSettings.aiConfigEncrypted,
                    iv: organizationSettings.aiConfigIv,
                  })
                  .from(organizationSettings)
                  .where(
                    eq(organizationSettings.organizationId, organizationId),
                  );
                if (first === "removal") {
                  expect(row).toEqual({ ciphertext: null, iv: null });
                  return;
                }
                const kept = await decryptAIConfig(
                  organizationId,
                  row?.ciphertext,
                  row?.iv,
                );
                expect(
                  kept.unwrap().providers.map(({ provider }) => provider),
                ).toEqual(winners.map(({ provider }) => provider));
              } finally {
                await fixture.cleanup();
              }
            },
          );
        } finally {
          probe.mockRestore();
        }
      },
    );
  },
);
