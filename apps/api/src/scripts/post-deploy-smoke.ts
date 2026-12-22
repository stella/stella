import { TaggedError } from "better-result";
/**
 * Post-deploy chat smoke against a *deployed* API.
 *
 * CI builds and the in-repo image smokes run with an AI key present in
 * the test environment, so a config-dependent runtime break that only
 * appears under the actually-deployed configuration (for example a
 * bring-your-own-key deployment where no platform AI key is set, or a
 * provider that fails to initialize from the deployed secrets) never
 * shows up before users do. This script runs an authenticated request
 * against the deployed API and treats any 5xx (or an SSE error frame on
 * the chat stream) as a failed deploy. It is a catch-all: it does not
 * care *why* a route 5xxes, only that one does.
 *
 * The default smoke organization has no AI configured, so its chat send
 * may answer with the explicit no-AI 403. A second smoke organization
 * (see post-deploy-smoke-chat.ts) runs a real model turn; for it the same
 * 403 is a failure.
 *
 * Auth reuses the existing secret-guarded smoke-session mechanism
 * (`POST /smoke/session`, handlers/smoke + lib/smoke-session). That
 * route exists only where SMOKE_SESSION_SECRET is configured, which
 * infrastructure injects on non-production deployments only, so this
 * script is a staging-only check by construction.
 *
 * Self-contained on purpose: it imports nothing from the app (no DB
 * client, no env module) so it can run as a standalone `bun` invocation
 * from a deploy job without booting the server or opening a connection.
 */
import * as v from "valibot";

import { pushEach } from "@stll/collections";
import { sleep } from "@stll/concurrency/sleep";
import { printError, sanitizeErrorForOutput } from "@stll/errors";
import { fetchWithTimeout, type FetchWithTimeoutInit } from "@stll/fetch";
import { Temporal } from "@stll/time";

import type {
  agUiSendMessageBodySchema,
  ChatSendRequest,
} from "@/api/handlers/chat/chat-schema";
import type { ChatPart } from "@/api/handlers/chat/types";
import type { ApiRouteKey } from "@/api/http/api-route-types";
import { createSafeId } from "@/api/lib/branded-types";
import {
  isProgressFrame,
  isRunErrorFrame,
  parseStreamDataFrames,
  readWithDeadline,
  runAIChatJourney,
  type SmokeRequest,
  streamFramesOf,
} from "@/api/scripts/post-deploy-smoke-chat";

const cancelBodyQuietly = async (
  body: ReadableStream<Uint8Array> | null | undefined,
): Promise<void> => {
  if (!body) {
    return;
  }
  try {
    await body.cancel();
  } catch {
    // Stream already closed or aborted.
  }
};

const SMOKE_SESSION_TIMEOUT_MS = 15_000;
const READ_CHECK_TIMEOUT_MS = 15_000;
const CHAT_SEND_TIMEOUT_MS = 60_000;
const REVISION_READINESS_TIMEOUT_MS = 600_000;

// Optional edge access header, sent on every request when the deployed
// environment's edge expects one. Absent env keeps this a no-op.
const EDGE_HEADER_NAME = process.env["E2E_EDGE_HEADER_NAME"] ?? "";
const EDGE_HEADER_VALUE = process.env["E2E_EDGE_HEADER_VALUE"] ?? "";
const EDGE_HEADERS: Record<string, string> =
  EDGE_HEADER_NAME && EDGE_HEADER_VALUE
    ? { [EDGE_HEADER_NAME]: EDGE_HEADER_VALUE }
    : {};
const REVISION_READINESS_INTERVAL_MS = 5000;
const REVISION_READINESS_LOG_INTERVAL_MS = 30_000;
const REVISION_READINESS_STABLE_SAMPLES = 3;
// Cap how much of the chat SSE stream we read while looking for an
// early error frame. A healthy turn streams far more than this; we only
// need the opening frames to tell "started streaming" from "failed".
const CHAT_STREAM_PREFIX_BYTES = 64 * 1024;
const CHAT_STREAM_READ_TIMEOUT_MS = 20_000;
const AI_UNAVAILABLE_STATUS = 403;
const AI_UNAVAILABLE_MESSAGE_FRAGMENT = "AI is not available";
const CHAT_STREAM_CONTENT_TYPE = "text/event-stream";

class PostDeploySmokeError extends TaggedError("PostDeploySmokeError")<{
  message: string;
  cause?: unknown;
}> {}

const smokeSessionSchema = v.strictObject({
  cookieName: v.string(),
  cookieValue: v.string(),
  expiresAt: v.string(),
});

type SmokeSession = v.InferOutput<typeof smokeSessionSchema>;

const CHECK_MODE = {
  /** Pass only on a 2xx status (used for the auth precondition). */
  okOnly: "okOnly",
  /** Pass on 2xx, or the explicit no-AI 403 business response. */
  chatSend: "chatSend",
} as const;

type HttpCheck =
  | {
      name: string;
      status: number;
      mode: typeof CHECK_MODE.okOnly;
    }
  | {
      body: string;
      name: string;
      status: number;
      mode: typeof CHECK_MODE.chatSend;
    };

type EvaluatedCheck = {
  name: string;
  ok: boolean;
  detail: string;
};

/** 5xx is the failure signal: a config-dependent runtime break. */
export const isServerError = (status: number): boolean =>
  status >= 500 && status <= 599;

const isSuccess = (status: number): boolean => status >= 200 && status < 300;

export const isExpectedChatBusinessResponse = (
  status: number,
  body: string,
): boolean =>
  status === AI_UNAVAILABLE_STATUS &&
  body.includes(AI_UNAVAILABLE_MESSAGE_FRAGMENT);

export const evaluateHttpCheck = (check: HttpCheck): EvaluatedCheck => {
  if (check.mode === CHECK_MODE.okOnly) {
    return {
      name: check.name,
      ok: isSuccess(check.status),
      detail: `${String(check.status)} (expected 2xx)`,
    };
  }

  const ok =
    isSuccess(check.status) ||
    isExpectedChatBusinessResponse(check.status, check.body);
  return {
    name: check.name,
    ok,
    detail: `${String(check.status)} (expected 2xx stream or 403 no-AI response)`,
  };
};

const isChatStreamContentType = (contentType: string | null): boolean => {
  if (!contentType) {
    return false;
  }
  const mediaType = contentType.split(";").at(0)?.trim().toLowerCase();
  return mediaType === CHAT_STREAM_CONTENT_TYPE;
};

export const evaluateChatStreamContentType = (
  contentType: string | null,
): EvaluatedCheck => {
  const observed =
    contentType && contentType.trim().length > 0
      ? contentType.trim()
      : "missing";
  return {
    name: `${"POST /v1/chat" satisfies ApiRouteKey}/ (stream content-type)`,
    ok: isChatStreamContentType(contentType),
    detail: `${observed} (expected ${CHAT_STREAM_CONTENT_TYPE})`,
  };
};

/**
 * The chat handler streams AG-UI events. A failure inside the stream is a
 * `RUN_ERROR` frame rather than an HTTP status, so a 200 alone does not
 * prove the turn started cleanly.
 */
export const streamPrefixHasError = (prefix: string): boolean =>
  streamFramesOf(prefix).some(isRunErrorFrame);

const streamPrefixHasDataFrame = (prefix: string): boolean =>
  parseStreamDataFrames(prefix).length > 0;

export const streamPrefixHasMeaningfulFrame = (prefix: string): boolean =>
  streamFramesOf(prefix).some(isProgressFrame);

export const evaluateChatStreamPrefix = (prefix: string): EvaluatedCheck => {
  if (!streamPrefixHasDataFrame(prefix)) {
    return {
      name: `${"POST /v1/chat" satisfies ApiRouteKey}/ (stream)`,
      ok: false,
      detail: "stream closed before emitting a data frame",
    };
  }

  if (streamPrefixHasError(prefix)) {
    return {
      name: `${"POST /v1/chat" satisfies ApiRouteKey}/ (stream)`,
      ok: false,
      detail: "stream emitted an error frame",
    };
  }

  if (!streamPrefixHasMeaningfulFrame(prefix)) {
    return {
      name: `${"POST /v1/chat" satisfies ApiRouteKey}/ (stream)`,
      ok: false,
      detail: "stream closed before assistant progress or finish",
    };
  }

  return {
    name: `${"POST /v1/chat" satisfies ApiRouteKey}/ (stream)`,
    ok: true,
    detail: "stream made assistant progress without an error frame",
  };
};

export const allChecksPassed = (checks: EvaluatedCheck[]): boolean =>
  checks.every((check) => check.ok);

type HealthRevisionInput = {
  body: unknown;
  expectedCommit: string | undefined;
  status: number;
};

const getObjectProperty = (value: unknown, property: string): unknown => {
  if (typeof value !== "object" || value === null || !(property in value)) {
    return undefined;
  }
  return Reflect.get(value, property);
};

const getCommitFromHealthBody = (body: unknown): string | null => {
  const commit = getObjectProperty(body, "commit");
  if (typeof commit === "string") {
    return commit;
  }
  return null;
};

export const evaluateHealthRevision = ({
  body,
  expectedCommit,
  status,
}: HealthRevisionInput): EvaluatedCheck => {
  const httpCheck = evaluateHttpCheck({
    name: "GET /health" satisfies ApiRouteKey,
    status,
    mode: CHECK_MODE.okOnly,
  });
  if (!httpCheck.ok || !expectedCommit) {
    return httpCheck;
  }

  const commit = getCommitFromHealthBody(body);
  if (commit === expectedCommit) {
    return {
      name: "GET /health" satisfies ApiRouteKey,
      ok: true,
      detail: `${String(status)} serving ${commit}`,
    };
  }

  return {
    name: "GET /health" satisfies ApiRouteKey,
    ok: false,
    detail: commit
      ? `${String(status)} serving stale commit ${commit}`
      : `${String(status)} without a commit marker`,
  };
};

const sessionCookieHeader = (session: SmokeSession): string =>
  `${session.cookieName}=${session.cookieValue}`;

const parseSmokeSession = (value: unknown): SmokeSession => {
  const parsed = v.safeParse(smokeSessionSchema, value);
  if (parsed.success) {
    return parsed.output;
  }
  throw new PostDeploySmokeError({
    message: "Smoke session response did not match the expected shape",
    cause: parsed.issues,
  });
};

type ChatSmokeBody = v.InferOutput<typeof agUiSendMessageBodySchema>;

/**
 * Minimal valid AG-UI `POST /v1/chat/` envelope that triggers a real chat
 * turn: a fresh global thread (the handler creates it) plus one user text
 * message. No workspace is referenced, so no matter provisioning is needed
 * for the synthetic org.
 */
export const buildChatSmokeBody = (): ChatSmokeBody => {
  const threadId = createSafeId<"chatThread">();
  const runId = Bun.randomUUIDv7();
  const message = {
    id: createSafeId<"chatMessage">(),
    role: "user",
    parts: [
      {
        type: "text",
        content: "ping",
      } satisfies Extract<ChatPart, { type: "text" }>,
    ],
  } as const satisfies ChatSendRequest["message"];
  const forwardedProps = {
    threadId,
    runId,
    sendMode: "rawOverride",
    message,
  } as const satisfies ChatSendRequest;

  return {
    threadId,
    runId,
    state: {},
    messages: [message],
    tools: [],
    context: [],
    forwardedProps,
    data: forwardedProps,
  } satisfies ChatSmokeBody;
};

/**
 * The script's one outbound boundary: every check is a path on the
 * deployment under test.
 */
const smokeFetch = async (
  baseUrl: string,
  path: string,
  init: FetchWithTimeoutInit,
): Promise<Response> =>
  // oxlint-disable-next-line require-safe-outbound-target/require-safe-outbound-target -- operator-run smoke test against the deployment named by SMOKE_API_URL
  await fetchWithTimeout(`${baseUrl}${path}`, init);

const SMOKE_PRINCIPAL_AI = "ai";

const mintSmokeSession = async (
  baseUrl: string,
  secret: string,
  principal?: typeof SMOKE_PRINCIPAL_AI,
): Promise<SmokeSession> => {
  const query = principal ? `?principal=${principal}` : "";
  const response = await smokeFetch(baseUrl, `/smoke/session${query}`, {
    method: "POST",
    headers: { "x-smoke-secret": secret, ...EDGE_HEADERS },
    timeoutMs: SMOKE_SESSION_TIMEOUT_MS,
  });
  const evaluated = evaluateHttpCheck({
    name: "POST /smoke/session" satisfies ApiRouteKey,
    status: response.status,
    mode: CHECK_MODE.okOnly,
  });
  if (!evaluated.ok) {
    throw new PostDeploySmokeError({
      message:
        `Could not mint a smoke session: ${evaluated.detail}. ` +
        "Verify SMOKE_SESSION_SECRET matches the deployed value and that " +
        "the target environment enables the smoke route.",
    });
  }
  return parseSmokeSession(await response.json());
};

const readAuthenticated = async (
  baseUrl: string,
  path: string,
  cookie: string,
): Promise<EvaluatedCheck> => {
  const response = await smokeFetch(baseUrl, path, {
    headers: { cookie, ...EDGE_HEADERS },
    timeoutMs: READ_CHECK_TIMEOUT_MS,
  });
  return evaluateHttpCheck({
    name: `GET ${path}`,
    status: response.status,
    mode: CHECK_MODE.okOnly,
  });
};

const readHealth = async (baseUrl: string): Promise<EvaluatedCheck> => {
  const response = await smokeFetch(baseUrl, "/health", {
    headers: EDGE_HEADERS,
    timeoutMs: READ_CHECK_TIMEOUT_MS,
  });
  let body: unknown = null;
  if (response.ok) {
    try {
      body = await response.json();
    } catch (error) {
      return {
        name: "GET /health",
        ok: false,
        detail: `status ${response.status} with non-JSON body: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  return evaluateHealthRevision({
    body,
    expectedCommit: process.env["EXPECTED_COMMIT"],
    status: response.status,
  });
};

const writeReadinessLog = (message: string): void => {
  process.stdout.write(`[api-readiness] ${message}\n`);
};

const waitForApiRevision = async (baseUrl: string): Promise<void> => {
  const expectedCommit = process.env["EXPECTED_COMMIT"];
  if (!expectedCommit) {
    return;
  }

  const deadline =
    Temporal.Now.instant().epochMilliseconds + REVISION_READINESS_TIMEOUT_MS;
  let consecutive = 0;
  let lastDetail = "no readiness samples collected";
  let nextPeriodicLogAt = 0;

  writeReadinessLog(
    `waiting for ${expectedCommit} for up to ${
      REVISION_READINESS_TIMEOUT_MS / 1000
    }s`,
  );

  while (Temporal.Now.instant().epochMilliseconds < deadline) {
    let check: EvaluatedCheck;
    try {
      check = await readHealth(baseUrl);
    } catch (error) {
      check = {
        name: "GET /health" satisfies ApiRouteKey,
        ok: false,
        detail: `request failed: ${errorMessage(error)}`,
      };
    }

    const now = Temporal.Now.instant().epochMilliseconds;
    consecutive = check.ok ? consecutive + 1 : 0;
    if (check.detail !== lastDetail || now >= nextPeriodicLogAt) {
      writeReadinessLog(
        `${check.ok ? "ready" : "waiting"} (${check.detail}); stable samples ${String(
          consecutive,
        )}/${String(REVISION_READINESS_STABLE_SAMPLES)}`,
      );
      nextPeriodicLogAt = now + REVISION_READINESS_LOG_INTERVAL_MS;
    }
    lastDetail = check.detail;

    if (consecutive >= REVISION_READINESS_STABLE_SAMPLES) {
      writeReadinessLog(`ready after ${String(consecutive)} stable samples`);
      return;
    }

    await sleep(REVISION_READINESS_INTERVAL_MS);
  }

  throw new PostDeploySmokeError({
    message:
      `API did not stably serve ${expectedCommit} within ` +
      `${String(REVISION_READINESS_TIMEOUT_MS / 1000)}s. ` +
      `Last sample: ${lastDetail}`,
  });
};

type ReadStreamPrefixOptions = {
  maxBytes?: number;
  timeoutMs?: number;
};

export const readStreamPrefix = async (
  response: Response,
  {
    maxBytes = CHAT_STREAM_PREFIX_BYTES,
    timeoutMs = CHAT_STREAM_READ_TIMEOUT_MS,
  }: ReadStreamPrefixOptions = {},
): Promise<string> => {
  if (!response.body) {
    return "";
  }
  const decoder = new TextDecoder();
  const deadline = Temporal.Now.instant().epochMilliseconds + timeoutMs;
  let buffered = "";
  const reader = response.body.getReader();
  try {
    while (buffered.length < maxBytes) {
      const { done, value } = await readWithDeadline(
        reader,
        deadline,
        "Chat stream did not produce a readable prefix before timeout",
      );
      if (done) {
        break;
      }
      if (value) {
        buffered += decoder.decode(value, { stream: true });
        if (
          streamPrefixHasError(buffered) ||
          streamPrefixHasMeaningfulFrame(buffered)
        ) {
          break;
        }
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Stream already closed or aborted.
    } finally {
      reader.releaseLock();
    }
    reader.releaseLock();
  }
  return buffered;
};

const sendChat = async (
  baseUrl: string,
  cookie: string,
): Promise<EvaluatedCheck[]> => {
  const response = await smokeFetch(baseUrl, "/v1/chat/", {
    method: "POST",
    headers: {
      cookie,
      "content-type": "application/json",
      ...EDGE_HEADERS,
    },
    body: JSON.stringify(buildChatSmokeBody()),
    timeoutMs: CHAT_SEND_TIMEOUT_MS,
  });

  const httpCheck = evaluateHttpCheck({
    name: `${"POST /v1/chat" satisfies ApiRouteKey}/`,
    status: response.status,
    mode: CHECK_MODE.chatSend,
    body: isSuccess(response.status) ? "" : await response.text(),
  });

  // Only inspect the stream when the request actually streamed (2xx). A
  // non-streaming no-AI response is captured by httpCheck; every other
  // non-2xx status fails there.
  if (!isSuccess(response.status)) {
    return [httpCheck];
  }

  const streamTypeCheck = evaluateChatStreamContentType(
    response.headers.get("content-type"),
  );
  if (!streamTypeCheck.ok) {
    await cancelBodyQuietly(response.body);
    return [httpCheck, streamTypeCheck];
  }

  let streamCheck: EvaluatedCheck;
  try {
    const prefix = await readStreamPrefix(response);
    streamCheck = evaluateChatStreamPrefix(prefix);
  } catch (error) {
    streamCheck = {
      name: `${"POST /v1/chat" satisfies ApiRouteKey}/ (stream)`,
      ok: false,
      detail: `stream read failed: ${errorMessage(error)}`,
    };
  }
  return [httpCheck, streamTypeCheck, streamCheck];
};

const resolveBaseUrl = (): string => {
  const raw =
    process.argv[2] ??
    process.env["SMOKE_API_URL"] ??
    process.env["E2E_API_URL"];
  if (!raw) {
    throw new PostDeploySmokeError({
      message:
        "Target API base URL is required (pass as the first argument or set " +
        "SMOKE_API_URL / E2E_API_URL), e.g. https://api-staging.stll.app",
    });
  }
  return raw.replace(/(?<!\/)\/+$/u, "");
};

const errorMessage = (error: unknown): string => {
  const safeError = sanitizeErrorForOutput(error);
  return safeError instanceof Error ? safeError.message : String(safeError);
};

/**
 * `SMOKE_AI_JOURNEY` picks what runs: unset runs everything, `skip` only the
 * deterministic checks, `only` only the real model turn. The deploy workflow
 * runs the two halves as separate steps so the model turn can be report-only.
 */
const AI_JOURNEY_MODE = {
  all: "all",
  only: "only",
  skip: "skip",
} as const;

type AIJourneyMode = (typeof AI_JOURNEY_MODE)[keyof typeof AI_JOURNEY_MODE];

export const parseAIJourneyMode = (
  value: string | undefined,
): AIJourneyMode => {
  if (value === undefined || value === "") {
    return AI_JOURNEY_MODE.all;
  }
  if (value === AI_JOURNEY_MODE.only || value === AI_JOURNEY_MODE.skip) {
    return value;
  }
  throw new PostDeploySmokeError({
    message: `SMOKE_AI_JOURNEY must be unset, "skip" or "only", got "${value}"`,
  });
};

/**
 * The real model turn as the AI smoke organization. A missing provider key
 * fails it rather than silently skipping the only check that reaches a model.
 */
const runAIJourney = async (
  baseUrl: string,
  secret: string,
): Promise<EvaluatedCheck[]> => {
  const apiKey = process.env["SMOKE_AI_OPENAI_API_KEY"];
  if (!apiKey) {
    return [
      {
        name: "AI chat journey",
        ok: false,
        detail:
          "SMOKE_AI_OPENAI_API_KEY is not set; the deploy workflow passes it " +
          "from the STAGING_SMOKE_OPENAI_API_KEY secret",
      },
    ];
  }

  let cookie = sessionCookieHeader(
    await mintSmokeSession(baseUrl, secret, SMOKE_PRINCIPAL_AI),
  );
  const refreshSession = async (): Promise<void> => {
    cookie = sessionCookieHeader(
      await mintSmokeSession(baseUrl, secret, SMOKE_PRINCIPAL_AI),
    );
  };
  const request: SmokeRequest = async (path, { body, method, timeoutMs }) =>
    await smokeFetch(baseUrl, path, {
      method: method ?? "GET",
      headers: {
        cookie,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...EDGE_HEADERS,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      timeoutMs,
    });
  return await runAIChatJourney({ apiKey, refreshSession, request });
};

const main = async (): Promise<void> => {
  const baseUrl = resolveBaseUrl();
  const secret = process.env["SMOKE_SESSION_SECRET"];
  if (!secret) {
    throw new PostDeploySmokeError({
      message:
        "SMOKE_SESSION_SECRET is required to authenticate the post-deploy smoke",
    });
  }

  const mode = parseAIJourneyMode(process.env["SMOKE_AI_JOURNEY"]);

  await waitForApiRevision(baseUrl);

  const checks: EvaluatedCheck[] = [];
  if (mode !== AI_JOURNEY_MODE.only) {
    const session = await mintSmokeSession(baseUrl, secret);
    const cookie = sessionCookieHeader(session);
    checks.push(await readHealth(baseUrl));
    checks.push(await readAuthenticated(baseUrl, "/v1/chat/threads", cookie));
    pushEach(checks, await sendChat(baseUrl, cookie));
  }
  if (mode === AI_JOURNEY_MODE.skip) {
    process.stdout.write("[skip] AI chat journey (SMOKE_AI_JOURNEY=skip)\n");
  } else {
    pushEach(checks, await runAIJourney(baseUrl, secret));
  }

  for (const check of checks) {
    const marker = check.ok ? "ok  " : "FAIL";
    process.stdout.write(`[${marker}] ${check.name}: ${check.detail}\n`);
  }

  if (!allChecksPassed(checks)) {
    const failed = checks
      .filter((check) => !check.ok)
      .map((check) => check.name)
      .join(", ");
    throw new PostDeploySmokeError({
      message: `Post-deploy smoke failed against ${baseUrl}: ${failed}`,
    });
  }

  process.stdout.write(`Post-deploy smoke passed against ${baseUrl}\n`);
};

if (import.meta.main) {
  main().catch((error: unknown) => {
    printError(error);
    process.exit(1);
  });
}
