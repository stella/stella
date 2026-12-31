import { spyOn } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";

import { auditLogs, usageEvents, workspaces } from "@/api/db/schema";
import { makeM4aAudioBytes } from "@/api/handlers/dictation/audio-fixtures.test-helper";
import { dictationBodySchema } from "@/api/handlers/dictation/schema";
import transcribe from "@/api/handlers/dictation/transcribe";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { RedisRateLimitContext } from "@/api/lib/rate-limit/redis-context";
import {
  memberSafeDb,
  memberScopedDb,
} from "@/api/tests/helpers/application-role-db";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";

testRlsWriteWorkflow(
  transcribe,
  "dictation bills one transcribed chunk to its matter, and neither a hidden matter nor a provider outage is billed",
  async (verify, { testDb, ids }) => {
    const { orgA: organizationId, wsA1: matterId, userA1: userId } = ids;
    const scope = { organizationId, workspaceIds: [matterId], userId };
    const safeDb = memberSafeDb(testDb, scope);
    const scopedDb = memberScopedDb(testDb, scope);
    const modelId = "mistralai/voxtral-mini-transcribe";
    const text = "K návrhu Žofie Černé a Ľubomíra Kováča.";
    const vocabulary = ["Žofia Černá"];
    const apiKey = "organization-openrouter-fixture";
    const durationMs = 20_000;
    const audio = makeM4aAudioBytes(durationMs);

    const input = (target: typeof matterId) => {
      const request = new Request(
        "https://stella.test/v1/dictation/transcribe",
        {
          method: "POST",
        },
      );
      return createTestHandlerContext<Parameters<typeof transcribe.handler>[0]>(
        {
          safeDb,
          scopedDb,
          request,
          route: "/v1/dictation/transcribe",
          audit: createAuditRecorder({
            organizationId,
            userId,
            workspaceId: null,
            request,
            server: null,
          }),
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
          orgAIConfig: {
            providers: [{ provider: "openrouter", apiKey }],
            overrideModels: null,
            decision: null,
          },
          managedAIResidency: "eu",
          // Row security decides which matters the member can see.
          getWorkspaceAccess: async (id) =>
            await scopedDb(async (tx) => {
              const rows = await tx
                .select({ id: workspaces.id, status: workspaces.status })
                .from(workspaces)
                .where(eq(workspaces.id, id));
              return rows.at(0) ?? null;
            }),
          body: v.parse(dictationBodySchema, {
            file: new File([audio], "hlas.m4a", { type: "audio/mp4" }),
            modelId,
            language: "cs",
            vocabulary: JSON.stringify(vocabulary),
            matterId: target,
          }),
        },
      );
    };

    // The provider transcribes one chunk, then is unavailable.
    const transcribed: unknown[] = [];
    const outage = { triggered: false };
    const provider = Object.assign(
      async (
        url: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        if (transcribed.length > 0) {
          outage.triggered = true;
          return new Response(null, { status: 503 });
        }
        const body: unknown = JSON.parse(v.parse(v.string(), init?.body));
        transcribed.push({
          url: url instanceof Request ? url.url : String(url),
          authorization: new Headers(init?.headers).get("authorization"),
          body,
        });
        return Response.json({
          text,
          language: "cs",
          duration: durationMs / 1000,
        });
      },
      { preconnect: fetch.preconnect },
    );

    // Only the limiter's store is replaced; the handler's budgets run on it.
    const charges = new Map<string, number>();
    const increment = spyOn(
      RedisRateLimitContext.prototype,
      "increment",
    ).mockImplementation(async (key, duration = 60_000) => {
      const counterKey = key.split("\u001f").at(0) ?? key;
      const count = (charges.get(counterKey) ?? 0) + 1;
      charges.set(counterKey, count);
      return await Promise.resolve({
        count,
        start: 0,
        nextReset: new Date(duration),
      });
    });

    // Read as the owner across both organizations, so a row filed under the
    // wrong tenant is seen too.
    const read = async () => {
      const organizations = [organizationId, ids.orgB];
      const usage = await testDb
        .select()
        .from(usageEvents)
        .where(inArray(usageEvents.organizationId, organizations));
      const audits = await testDb
        .select()
        .from(auditLogs)
        .where(
          and(
            inArray(auditLogs.organizationId, organizations),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.USAGE_EVENT),
          ),
        );
      const stored = JSON.stringify({ usage, audits });
      return {
        usage: usage.map((row) => ({
          organizationId: row.organizationId,
          workspaceId: row.workspaceId,
          userId: row.userId,
          actionType: row.actionType,
          modelRole: row.modelRole,
          isByok: row.isByok,
          unitsConsumed: row.unitsConsumed,
          rawUsageMicroUnits: row.rawUsageMicroUnits,
          modelProvider: row.modelProvider,
          modelId: row.modelId,
          requestedModelId: row.requestedModelId,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
        })),
        audits: audits.map((row) => ({
          organizationId: row.organizationId,
          workspaceId: row.workspaceId,
          userId: row.userId,
          action: row.action,
          operation: row.metadata?.["operation"],
          modelId: row.metadata?.["modelId"],
          durationMs: row.metadata?.["durationMs"],
          namesUsageEvent: usage.some(
            ({ idempotencyKey }) => idempotencyKey === row.resourceId,
          ),
        })),
        storesContent: [text, ...vocabulary].some((content) =>
          stored.includes(content),
        ),
        transcribed: [...transcribed],
      };
    };

    try {
      await withTestFetch(provider, async () => {
        await verify({
          read,
          before: {
            usage: [],
            audits: [],
            storesContent: false,
            transcribed: [],
          },
          refused: input(ids.wsB1),
          refusal: {
            code: 404,
            response: { code: "not_found", message: "Matter not found" },
          },
          retry: () => input(matterId),
          success: {
            text,
            segments: [],
            detectedLanguage: "cs",
            durationMs,
            modelId,
            vocabulary: "not-supported",
          },
          after: {
            usage: [
              {
                organizationId,
                workspaceId: matterId,
                userId,
                actionType: "transcription",
                modelRole: "transcription",
                isByok: true,
                // The organization's own key draws no stella units; the raw
                // usage is 20 s at the EU price, 11 USD per 200,000 s, in
                // units of 1/100,000 USD.
                unitsConsumed: 0,
                rawUsageMicroUnits: 110,
                modelProvider: "openrouter",
                modelId,
                requestedModelId: null,
                // Audio is measured in seconds, so no tokens are reported.
                inputTokens: null,
                outputTokens: null,
              },
            ],
            audits: [
              {
                organizationId,
                workspaceId: matterId,
                userId,
                action: AUDIT_ACTION.EXECUTE,
                operation: "dictation.transcribe",
                modelId,
                durationMs,
                namesUsageEvent: true,
              },
            ],
            storesContent: false,
            transcribed: [
              {
                url: "https://eu.openrouter.ai/api/v1/audio/transcriptions",
                authorization: `Bearer ${apiKey}`,
                body: {
                  model: modelId,
                  input_audio: { data: audio.toBase64(), format: "m4a" },
                  language: "cs",
                  response_format: "json",
                  provider: { zdr: true, data_collection: "deny", options: {} },
                },
              },
            ],
          },
          // The same chunk sent again while the provider is down.
          replay: {
            code: 502,
            response: {
              code: "ai_provider_unavailable",
              message:
                "The transcription provider could not process this audio chunk.",
              hint: "Retry the audio chunk or select another available transcription model.",
              retryable: true,
              retryAfterMs: 1000,
            },
            fault: outage,
          },
        });
        // Both requests that passed the matter check were counted; the hidden
        // matter was refused before the budgets.
        deepStrictEqual(Object.fromEntries(charges), {
          [`dictation:user:${userId}`]: 2,
          [`dictation:organization:${organizationId}`]: 2,
        });
      });
    } finally {
      increment.mockRestore();
    }
  },
);
