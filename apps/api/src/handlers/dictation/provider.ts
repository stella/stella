import { Result } from "better-result";
import * as v from "valibot";

import {
  isTranscriptionModelId,
  TRANSCRIPTION_MODELS,
} from "@stll/ai-catalog/transcription";
import type {
  TranscriptionEndpoint,
  TranscriptionModelId,
  TranscriptionVocabularyMechanism,
} from "@stll/ai-catalog/transcription";
import { AI_FAILURE_CODES } from "@stll/api-contract";
import {
  MAX_TRANSCRIPTION_AUDIO_BYTES,
  MAX_TRANSCRIPTION_PROVIDER_BODY_BYTES,
  MAX_TRANSCRIPTION_VOCABULARY_TERM_LENGTH,
  MAX_TRANSCRIPTION_VOCABULARY_TERMS,
  TRANSCRIPTION_AUDIO_MEDIA_TYPES,
} from "@stll/api-contract/transcription";
import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { TimeoutError, withTimeout } from "@stll/concurrency/with-timeout";
import { classifyFailure } from "@stll/errors";
import { isLanguageCode } from "@stll/locales";
import { readCappedBytes } from "@stll/skills/streaming";

import {
  createUnreadableAudioError,
  readAdmissibleAudioDuration,
} from "@/api/handlers/dictation/audio-duration";
import {
  fetchManagedOpenRouterTranscription,
  MANAGED_TRANSCRIPTION_URLS,
  PROVIDER_DATA_POLICY,
} from "@/api/lib/chat/provider-data-policy";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { REQUEST_WORK_LIMIT_MS } from "@/api/lib/load/request-time-limits";
import { logger } from "@/api/lib/observability/logger";
import { admittedDispatchSignal } from "@/api/lib/rate-limit/model-dispatch-admission";
import type { ModelDispatchScope } from "@/api/lib/rate-limit/model-dispatch-admission";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const PROVIDER_TIMEOUT_MS = REQUEST_WORK_LIMIT_MS;
const RETRY_AFTER_MS = 1000;
const MAX_SAFE_SECONDS = Number.MAX_SAFE_INTEGER / 1000;
const MIME_FORMATS = {
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
} as const satisfies Record<
  (typeof TRANSCRIPTION_AUDIO_MEDIA_TYPES)[number],
  "wav" | "m4a"
>;
type AudioFormat = (typeof MIME_FORMATS)[keyof typeof MIME_FORMATS];
export const VOCABULARY_STATUS = {
  none: "not-supported",
  "groq-prompt": "applied",
  "azure-phrase-list": "applied",
  "context-hint": "not-supported",
} as const satisfies Record<
  TranscriptionVocabularyMechanism,
  "applied" | "not-supported"
>;

const timingSchema = v.object({
  startMs: v.pipe(v.number(), v.integer(), v.minValue(0)),
  endMs: v.pipe(v.number(), v.integer(), v.minValue(0)),
  text: v.string(),
});
export const transcriptionResultSchema = v.object({
  text: v.string(),
  segments: v.array(timingSchema),
  words: v.optional(v.array(timingSchema)),
  detectedLanguage: v.nullable(v.string()),
  durationMs: v.pipe(v.number(), v.integer(), v.minValue(1)),
  modelId: v.string(),
  vocabulary: v.picklist(Object.values(VOCABULARY_STATUS)),
});
export type TranscriptionResult = v.InferOutput<
  typeof transcriptionResultSchema
>;

const secondsSchema = v.pipe(
  v.number(),
  v.finite(),
  v.minValue(0),
  v.maxValue(MAX_SAFE_SECONDS),
);
const wireTimingSchema = v.object({
  start: secondsSchema,
  end: secondsSchema,
});
const wireSchema = v.object({
  text: v.string(),
  language: v.optional(v.string()),
  duration: v.optional(secondsSchema),
  segments: v.optional(
    v.array(v.object({ ...wireTimingSchema.entries, text: v.string() })),
    [],
  ),
  words: v.optional(
    v.array(v.object({ ...wireTimingSchema.entries, word: v.string() })),
  ),
  usage: v.optional(v.object({ seconds: v.optional(secondsSchema) })),
});

export const unavailable = () =>
  classifyFailure(
    new HandlerError({
      status: 503,
      code: AI_FAILURE_CODES.managed_provider_unavailable,
      message:
        "Transcription is unavailable for the selected model and region.",
      hint: "Select a transcription model available in your organization's region.",
      retryable: false,
    }),
    "model_unavailable",
  );

const oversize = () =>
  new HandlerError({
    status: 413,
    code: "audio_too_large",
    message: "The audio chunk exceeds the transcription request limit.",
    hint: "Split the recording into smaller audio chunks.",
  });

const providerFailure = (retryable: boolean) =>
  classifyFailure(
    new HandlerError({
      status: 502,
      code: AI_FAILURE_CODES.provider_unavailable,
      message: "The transcription provider could not process this audio chunk.",
      hint: "Retry the audio chunk or select another available transcription model.",
      ...(retryable
        ? { retryable: true, retryAfterMs: RETRY_AFTER_MS }
        : { retryable: false }),
    }),
    "provider_unavailable",
  );

const timeoutFailure = () =>
  classifyFailure(
    new HandlerError({
      status: 503,
      code: AI_FAILURE_CODES.deadline_exceeded,
      message: "The transcription request timed out.",
      hint: "Retry with a shorter audio chunk.",
      retryable: true,
      retryAfterMs: RETRY_AFTER_MS,
    }),
    "model_deadline_exceeded",
  );

export const invalidResponse = () =>
  classifyFailure(
    new HandlerError({
      status: 502,
      code: AI_FAILURE_CODES.output_invalid,
      message: "The transcription provider returned an invalid response.",
      hint: "Retry the audio chunk or select another available transcription model.",
      retryable: false,
    }),
    "model_output_invalid",
  );

const vocabularyOptions = {
  none: (_terms: readonly string[]) => Result.ok({}),
  "groq-prompt": (terms: readonly string[]) =>
    Result.ok({
      groq: { prompt: terms.join(", ") },
    }),
  "azure-phrase-list": (terms: readonly string[]) =>
    Result.ok({
      azure: { phraseList: { phrases: terms } },
    }),
  "context-hint": (_terms: readonly string[]) =>
    Result.err(
      new HandlerError({
        status: 422,
        code: "transcription_vocabulary_unsupported",
        message:
          "Vocabulary hints are not supported for this transcription model.",
        hint: "Omit vocabulary terms or select a model with supported vocabulary hints.",
      }),
    ),
} as const satisfies Record<
  TranscriptionVocabularyMechanism,
  (terms: readonly string[]) => Result<object, HandlerError>
>;

type BuildTranscriptionRequestOptions = {
  audioBytes: Uint8Array;
  format: AudioFormat;
  modelId: TranscriptionModelId;
  language?: string | undefined;
  vocabulary?: readonly string[] | undefined;
};

export const buildTranscriptionRequest = ({
  audioBytes,
  format,
  modelId,
  language,
  vocabulary,
}: BuildTranscriptionRequestOptions) => {
  if (language !== undefined && !isLanguageCode(language)) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: "invalid_language",
        message: "The transcription language must be an ISO 639-1 code.",
        hint: "Use a supported two-letter language code or omit language for automatic detection.",
      }),
    );
  }
  if (audioBytes.byteLength > MAX_TRANSCRIPTION_AUDIO_BYTES) {
    return Result.err(oversize());
  }
  if (
    vocabulary !== undefined &&
    (vocabulary.length > MAX_TRANSCRIPTION_VOCABULARY_TERMS ||
      vocabulary.some(
        (term) =>
          term.length === 0 ||
          term.length > MAX_TRANSCRIPTION_VOCABULARY_TERM_LENGTH,
      ))
  ) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: "invalid_vocabulary",
        message: "Vocabulary terms exceed the transcription request limits.",
        hint: "Use fewer, shorter vocabulary terms.",
      }),
    );
  }
  const model = TRANSCRIPTION_MODELS[modelId];
  const policy = PROVIDER_DATA_POLICY.customer.openrouter.provider;
  const options =
    vocabulary === undefined || vocabulary.length === 0
      ? Result.ok({})
      : vocabularyOptions[model.vocabularyMechanism](vocabulary);
  if (options.isErr()) {
    return Result.err(options.error);
  }
  return Result.ok({
    model: modelId,
    input_audio: { data: audioBytes.toBase64(), format },
    ...(language === undefined ? {} : { language }),
    ...(model.timestamps === "none"
      ? { response_format: "json" }
      : {
          response_format: "verbose_json",
          timestamp_granularities:
            model.timestamps === "word" ? ["segment", "word"] : ["segment"],
        }),
    provider: {
      zdr: policy.zdr,
      data_collection: policy.dataCollection,
      ...(vocabulary === undefined || vocabulary.length === 0
        ? {}
        : { options: options.value }),
    },
  });
};

export const normalizeTranscriptionResponse = (
  body: unknown,
  modelId: TranscriptionModelId,
) => {
  const parsed = v.safeParse(wireSchema, body);
  if (!parsed.success) {
    return Result.err(invalidResponse());
  }
  const { text, language, duration, segments, words, usage } = parsed.output;
  const audioSeconds = duration ?? usage?.seconds;
  if (audioSeconds === undefined || Math.round(audioSeconds * 1000) < 1) {
    return Result.err(invalidResponse());
  }
  const timings = words === undefined ? segments : [...segments, ...words];
  if (timings.some(({ start, end }) => end < start || end > audioSeconds)) {
    return Result.err(invalidResponse());
  }
  return Result.ok({
    text,
    segments: segments.map(({ start, end, text: segmentText }) => ({
      startMs: Math.round(start * 1000),
      endMs: Math.round(end * 1000),
      text: segmentText,
    })),
    ...(words === undefined
      ? {}
      : {
          words: words.map(({ start, end, word }) => ({
            startMs: Math.round(start * 1000),
            endMs: Math.round(end * 1000),
            text: word,
          })),
        }),
    detectedLanguage: language ?? null,
    durationMs: Math.round(audioSeconds * 1000),
    modelId,
    vocabulary:
      VOCABULARY_STATUS[TRANSCRIPTION_MODELS[modelId].vocabularyMechanism],
  } satisfies TranscriptionResult);
};

/**
 * The audio chunk every provider gets: within the size limit, of an accepted
 * type, and of a duration read from the audio itself, which is what admits
 * and bills it.
 */
export const loadTranscriptionAudio = async (audio: File) => {
  if (audio.size > MAX_TRANSCRIPTION_AUDIO_BYTES) {
    return Result.err(oversize());
  }
  const mime = TRANSCRIPTION_AUDIO_MEDIA_TYPES.find(
    (candidate) => candidate === audio.type.split(";").at(0),
  );
  if (mime === undefined) {
    return Result.err(createUnreadableAudioError());
  }
  const format = MIME_FORMATS[mime];
  const loaded = await Result.tryPromise({
    try: async () => new Uint8Array(await audio.arrayBuffer()),
    catch: () => createUnreadableAudioError(),
  });
  if (loaded.isErr()) {
    return Result.err(loaded.error);
  }
  const duration = readAdmissibleAudioDuration(loaded.value, format);
  if (duration.isErr()) {
    return Result.err(duration.error);
  }
  return Result.ok({
    bytes: loaded.value,
    mime,
    format,
    durationMs: duration.value,
  });
};

// Keep upstream fields separate from the HTTP response and the error cause.
// Only catalog identifiers, a fixed origin and closed codes may reach diagnostics.
type ProviderRefusal = {
  status: number;
  code: string | null;
  modelId: TranscriptionModelId;
  endpoint: string;
};

const refusals = new WeakMap<object, ProviderRefusal>();
export const transcriptionRefusal = (error: object) => refusals.get(error);

const providerCode = v.union([
  v.pipe(v.number(), v.integer(), v.minValue(400), v.maxValue(599)),
  v.pipe(v.string(), v.regex(/^[45][0-9]{2}$/u)),
  v.picklist([
    "model_not_found",
    "no_available_provider",
    "provider_overloaded",
    "rate_limit_exceeded",
    "invalid_request_error",
    "insufficient_quota",
    "invalid_api_key",
    "quota_exceeded",
    "model_not_available",
    "invalid_model_id",
  ]),
]);
const refusalSchema = v.union([
  v.object({ error: v.object({ code: providerCode }) }),
  v.object({ detail: v.object({ status: providerCode }) }),
]);
const readRefusalCode = async (response: Response) => {
  const stream = response.body;
  if (stream === null) {
    return null;
  }
  const read = await Result.tryPromise(async () => {
    if (!response.headers.get("content-type")?.toLowerCase().includes("json")) {
      await stream.cancel();
      return null;
    }
    const bytes = await readCappedBytes(stream, 8192);
    if (bytes === null) {
      return null;
    }
    const parsed = v.safeParse(
      refusalSchema,
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
    if (!parsed.success) {
      return null;
    }
    return String(
      "error" in parsed.output
        ? parsed.output.error.code
        : parsed.output.detail.status,
    );
  });
  return read.isOk() ? read.value : null;
};

type RequestTranscriptionOptions = {
  fallback: boolean;
  modelId: TranscriptionModelId;
  endpoint: string;
  /** Sends the audio; the signal ends the request on timeout or abort. */
  send: (signal: AbortSignal) => Promise<Response>;
  normalize: (answer: unknown) => Result<TranscriptionResult, HandlerError>;
  signal: AbortSignal | undefined;
  scheduleTimeout: ScheduleTimeout | undefined;
};

/**
 * One request to a transcription provider within the provider timeout: a
 * refused or throttled request is a provider failure, retryable only when
 * the provider may recover, and the answer is read capped and normalized.
 */
export const requestTranscription = async ({
  modelId,
  endpoint,
  fallback,
  send,
  normalize,
  signal,
  scheduleTimeout,
}: RequestTranscriptionOptions): Promise<
  Result<TranscriptionResult, HandlerError>
> => {
  const fetched = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async (requestSignal) => {
          const response = await send(requestSignal);
          if (!response.ok) {
            const failure = providerFailure(
              response.status === 429 || response.status >= 500,
            );
            refusals.set(failure, {
              status: response.status,
              code: await readRefusalCode(response),
              modelId,
              endpoint,
            });
            return Result.err(failure);
          }
          if (response.body === null) {
            return Result.err(invalidResponse());
          }
          const answer = await readCappedBytes(
            response.body,
            MAX_RESPONSE_BYTES,
          );
          if (answer === null) {
            return Result.err(invalidResponse());
          }
          const decoded = Result.try({
            try: (): unknown =>
              JSON.parse(
                new TextDecoder("utf-8", { fatal: true }).decode(answer),
              ),
            catch: () => invalidResponse(),
          });
          if (decoded.isErr()) {
            return Result.err(decoded.error);
          }
          const normalized = normalize(decoded.value);
          if (fallback && normalized.isOk()) {
            logger.info("dictation.transcription.fallback_succeeded", {
              modelId,
              route: endpoint,
              outcome: `http_${response.status}_code_none`,
            });
          }
          return normalized;
        },
        {
          label: "Audio transcription",
          timeoutMs: PROVIDER_TIMEOUT_MS,
          signal,
          scheduleTimeout,
        },
      ),
    catch: (error) =>
      TimeoutError.is(error) ||
      (error instanceof Error && error.name === "TimeoutError")
        ? timeoutFailure()
        : providerFailure(true),
  });
  if (fetched.isErr()) {
    return Result.err(fetched.error);
  }
  return fetched.value;
};

type TranscribeAudioOptions = {
  fallback?: boolean;
  audio: File;
  modelId: string;
  language?: string | undefined;
  vocabulary?: readonly string[] | undefined;
  apiKey: string;
  /** The endpoint chosen for this model: the organization's region, or the
   *  global endpoint for a model the member chose outside it. */
  residency: TranscriptionEndpoint;
  scope: ModelDispatchScope;
  signal?: AbortSignal | undefined;
  fetch?: typeof fetchManagedOpenRouterTranscription | undefined;
  scheduleTimeout?: ScheduleTimeout | undefined;
};

type AdmittedTranscription = {
  transcript: TranscriptionResult;
  admittedDurationMs: number;
};

type TranscribeAudioResult = Result<AdmittedTranscription, HandlerError>;

export const transcribeAudio = async ({
  audio,
  modelId,
  language,
  vocabulary,
  apiKey,
  residency,
  scope,
  signal,
  fallback = false,
  fetch: fetchProvider = fetchManagedOpenRouterTranscription,
  scheduleTimeout,
}: TranscribeAudioOptions): Promise<TranscribeAudioResult> => {
  const abortSignal = admittedDispatchSignal({ ...scope, abortSignal: signal });
  if (!isTranscriptionModelId(modelId)) {
    return Result.err(unavailable());
  }
  const model = TRANSCRIPTION_MODELS[modelId];
  if (
    model.route !== "openrouter" ||
    model.residency[residency].status !== "available"
  ) {
    return Result.err(unavailable());
  }
  const loaded = await loadTranscriptionAudio(audio);
  if (loaded.isErr()) {
    return Result.err(loaded.error);
  }
  const { bytes, format: matchedFormat, durationMs } = loaded.value;
  const requestBody = buildTranscriptionRequest({
    audioBytes: bytes,
    format: matchedFormat,
    modelId,
    language,
    vocabulary,
  });
  if (requestBody.isErr()) {
    return Result.err(requestBody.error);
  }
  const body = JSON.stringify(requestBody.value);
  if (Buffer.byteLength(body) > MAX_TRANSCRIPTION_PROVIDER_BODY_BYTES) {
    return Result.err(oversize());
  }
  const fetched = await requestTranscription({
    modelId,
    fallback,
    endpoint: new URL(MANAGED_TRANSCRIPTION_URLS[residency]).hostname,
    send: async (requestSignal) =>
      await fetchProvider(MANAGED_TRANSCRIPTION_URLS[residency], {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body,
        signal: requestSignal,
        redirect: "error",
        timeout: { type: "headers", ms: PROVIDER_TIMEOUT_MS },
      }),
    normalize: (answer) => normalizeTranscriptionResponse(answer, modelId),
    signal: abortSignal,
    scheduleTimeout,
  });
  if (fetched.isErr()) {
    return Result.err(fetched.error);
  }
  return Result.ok({
    transcript: fetched.value,
    admittedDurationMs: durationMs,
  });
};
