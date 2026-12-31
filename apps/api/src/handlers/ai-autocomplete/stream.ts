import { Result } from "better-result";
import * as v from "valibot";

import { SSE_MEDIA_TYPE } from "@/api/http/cache";
import { resolveCaching } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import {
  memberAIAccessError,
  storedAIConfigUnreadableError,
} from "@/api/lib/ai-config-response";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { applicationErrorMessage } from "@/api/lib/errors/application-error-message";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { type DocumentPrompt, documentPrompt } from "@/api/lib/prompt-safety";
import { startExecutionAdmission } from "@/api/lib/rate-limit/execution-admission";
import { memberSessionStreamBinding, sseResponse } from "@/api/lib/sse";
import { streamTanStackTextForTask } from "@/api/lib/tanstack-ai-generate";
import { noMatter, uncountedUsage } from "@/api/lib/usage/usage-attribution";

const MAX_PREFIX_CHARS = 8000;
const MAX_SUFFIX_CHARS = 4000;
const MAX_OUTPUT_TOKENS = 96;
const AUTOCOMPLETE_TIMEOUT_MS = 10_000;
const AUTOCOMPLETE_ACTION_KIND = "editor.autocomplete";
const AUTOCOMPLETE_STREAM_INTERRUPTED_MESSAGE = "stream interrupted";

const requestBody = v.object({
  prefix: v.pipe(v.string(), v.maxLength(MAX_PREFIX_CHARS)),
  suffix: v.optional(v.pipe(v.string(), v.maxLength(MAX_SUFFIX_CHARS))),
  headings: v.optional(
    v.pipe(v.array(v.pipe(v.string(), v.maxLength(240))), v.maxLength(8)),
  ),
  language: v.optional(v.pipe(v.string(), v.maxLength(8))),
});

const config = {
  effect: "write",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  responseMediaType: SSE_MEDIA_TYPE,
  mcp: { type: "internal", reason: "realtime_stream" },
  body: requestBody,
} satisfies HandlerConfig;

const SYSTEM_PROMPT = [
  "You complete the user's legal writing inline, one short continuation at a time.",
  "Continue from the cursor in the user's voice and language. Match register and terminology.",
  "Return only the continuation text. No quotes, no labels, no markdown, no preamble.",
  "Stop at the end of the current sentence or clause; never start a new paragraph.",
  "If the prefix already ends a complete thought, return an empty string.",
  "Never invent citations, case names, statute numbers, or authorities.",
].join(" ");

const buildUserPrompt = (input: {
  prefix: string;
  suffix?: string | undefined;
  headings?: readonly string[] | undefined;
  language?: string | undefined;
}): DocumentPrompt => {
  const sections: string[] = [];
  if (input.language) {
    sections.push(`Language: ${input.language}`);
  }
  if (input.headings && input.headings.length > 0) {
    sections.push(`Headings: ${input.headings.join(" › ")}`);
  }
  sections.push("--- Text before cursor ---");
  sections.push(input.prefix);
  if (input.suffix && input.suffix.length > 0) {
    sections.push("--- Text after cursor ---");
    sections.push(input.suffix);
  }
  return documentPrompt`${sections.join("\n")}\nContinue from the cursor. Output only the continuation.`;
};

export const createAutocompleteEventStream = (
  stream: AsyncIterable<string>,
  signal: AbortSignal,
): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      const writeEvent = (event: string, data: unknown) => {
        if (signal.aborted) {
          return;
        }
        controller.enqueue(
          encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
        );
      };
      try {
        for await (const delta of stream) {
          if (delta.length > 0) {
            writeEvent("token", { text: delta });
          }
        }
        writeEvent("done", {});
      } catch (error) {
        if (!signal.aborted) {
          writeEvent("error", {
            message: applicationErrorMessage(
              error,
              AUTOCOMPLETE_STREAM_INTERRUPTED_MESSAGE,
            ),
          });
        }
      } finally {
        if (!signal.aborted) {
          controller.close();
        }
      }
    },
  });

const autocompleteStream = createSafeRootHandler(
  config,
  async function* ({
    body,
    safeDb,
    scopedDb,
    session,
    request,
    user,
    getOrgAISettings,
  }) {
    const {
      managedAIResidency,
      orgAIConfig,
      orgAIConfigStatus,
      promptCachingEnabled,
    } = await getOrgAISettings();
    if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
      return Result.err(storedAIConfigUnreadableError());
    }

    const accessError = memberAIAccessError(orgAIConfigStatus);
    if (accessError) {
      return Result.err(accessError);
    }
    // The completion streams after the handler returns, so its admission is
    // held by the stream and released when the stream ends.
    const admission = yield* Result.await(
      startExecutionAdmission({
        organizationId: session.activeOrganizationId,
        userId: user.id,
        organizationStateDb: scopedDb,
        mode: "concurrency-only",
        actionKind: AUTOCOMPLETE_ACTION_KIND,
      }),
    );
    const reserved = await admission.reservePeriod(
      {
        actionKind: AUTOCOMPLETE_ACTION_KIND,
        logicalPhaseId: Bun.randomUUIDv7(),
      },
      scopedDb,
    );
    if (Result.isError(reserved)) {
      await admission.release();
      return Result.err(reserved.error);
    }
    const stream = yield* Result.try({
      try: () =>
        streamTanStackTextForTask({
          analytics: createTanStackAIAnalyticsCallbacks({
            feature: "ai.autocomplete",
            dataClass: "customer",
            modelTask: "short-text",
            modelTier: admission.modelAdmission.modelTier,
            orgAIConfig,
            traceId: Bun.randomUUIDv7(),
            usageMetering: uncountedUsage(
              admission.modelAdmission,
              safeDb,
              noMatter("unscoped_request"),
            ),
          }),
          userId: user.id,
          dataClass: "customer",
          task: "short-text",
          serviceTier: "standard",
          orgAIConfig,
          managedAIResidency,
          organizationId: session.activeOrganizationId,
          admission: admission.modelAdmission,
          // Root-scoped handler: no workspace id is available here.
          tenantWorkspaceIds: [],
          caching: resolveCaching({
            promptCachingEnabled,
            task: "short-text",
            scopeKey: null,
          }),
          abortSignal: AbortSignal.any([
            request.signal,
            admission.signal,
            AbortSignal.timeout(AUTOCOMPLETE_TIMEOUT_MS),
          ]),
          system: SYSTEM_PROMPT,
          prompt: buildUserPrompt({
            prefix: body.prefix,
            suffix: body.suffix,
            headings: body.headings,
            language: body.language,
          }) satisfies DocumentPrompt,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          temperature: 0.2,
        }),
      catch: (cause) => {
        if (cause instanceof HandlerError) {
          return cause;
        }
        return new HandlerError({
          status: 500,
          message: "Autocomplete is not available on this deployment.",
          cause,
        });
      },
    });

    const admittedStream = async function* () {
      try {
        yield* stream;
      } finally {
        await admission.release();
      }
    };
    const sse = createAutocompleteEventStream(admittedStream(), request.signal);

    return Result.ok(
      sseResponse(sse, memberSessionStreamBinding({ session, user })),
    );
  },
);

export default autocompleteStream;
