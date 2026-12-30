import { panic } from "better-result";

import { ApiProtocolFailure, createApiClient } from "@stll/api-client";
import type { ApiClientOptions, RequestTimeout } from "@stll/api-client";
import type { ConnectConnectorDecision } from "@stll/api-contract/chat-connector";
import { INTERNAL_UI_TRANSPORT_ROUTES } from "@stll/api-contract/internal-ui-transport";
import { liveBrowserResponseContract } from "@stll/api-contract/live-browser-operations";
import type { fetchWithTimeout } from "@stll/fetch";

import type { WebRoutes } from "@/generated/api-routes.gen";
import { getCoreTranslator } from "@/i18n/translator";
import { reportUnhandledMeResponse } from "@/lib/account/auth-code-report";
import { sessionFetch } from "@/lib/account/session-fetch";
import { noteSsrReadAnswer } from "@/lib/account/ssr-api-headers";
import { isBackgroundRead } from "@/lib/ai-execution/background-read";
import { getAnalytics } from "@/lib/analytics/provider";
import { externalApiOrigin } from "@/lib/api-origins";
import {
  getApiRequestHeaders,
  waitForSimulatedApiDelay,
} from "@/lib/api-request-context";
import { browserApiBaseUrl } from "@/lib/api-url";
import { actionAdmissionOutcome } from "@/lib/errors/action-admission";
import { observeActionAdmissionResponse } from "@/lib/errors/action-admission-response";
import { unwrapApiResponse } from "@/lib/errors/api";
import {
  notifyUserError,
  reportUserVisibleError,
} from "@/lib/errors/user-toast";
import { REPLAY_CAPABLE_ROUTES } from "@/lib/idempotency/replay-routes.gen";
import type { GrantedReadRoutes } from "@/lib/organization/permissions/granted-read-routes.gen";
import { REQUEST_TIMEOUTS_MS } from "@/lib/request-timeouts.gen";
import type { SafeId } from "@/lib/safe-id";
import { readSignalFor } from "@/ssr-read-lifetime";

export type { WebApiRoutes } from "@/lib/api-contract";

/** How long a request without a limit of its own may take. */
export const WEB_API_REQUEST_TIMEOUT_MS = 30_000;

type WebApiFetcherOwner = typeof fetchWithTimeout;
type ApiClientFetcher = NonNullable<ApiClientOptions["fetcher"]>;

export const createWebApiFetcher =
  (fetcher: WebApiFetcherOwner) =>
  async (
    url: Parameters<WebApiFetcherOwner>[0],
    { timeoutMs, signal, ...init }: Parameters<ApiClientFetcher>[1],
  ) => {
    const response = await fetcher(url, {
      ...init,
      // On the server a read also ends with the request it serves.
      signal: readSignalFor(init.method, signal ?? undefined),
      timeout: {
        type: "total",
        ms: timeoutMs ?? WEB_API_REQUEST_TIMEOUT_MS,
      },
    });
    noteSsrReadAnswer({ headers: init.headers, status: response.status });
    return response;
  };

// Types the API owns and the browser reads by name, re-exported from the
// lightweight type contract module.
export type {
  AskManual,
  DeterministicCheck,
  FallbackEntry,
  GradedPosition,
  IdealLanguage,
  Negotiation,
  PlaybookScope,
  PlaybookTrigger,
  Position,
  PositionSeverity,
  PositionStandard,
  ReferencePassage,
  TierRule,
} from "@/lib/api-contract";

export const browserSchemaReporting = {
  mode: "report-only",
  report({ method, routeTemplate, httpStatus, reason }) {
    getAnalytics().captureError(
      new ApiProtocolFailure({
        message: "API response does not match the declared schema",
        method,
        routeTemplate,
        httpStatus,
        reason,
      }),
      {
        fingerprintKey: "apiResponse:schema",
        scope: { type: "request", method, routeTemplate },
      },
    );
  },
} satisfies NonNullable<ApiClientOptions["schemaValidation"]>;

const DECLARED_TIMEOUTS_MS: ReadonlyMap<string, number> = new Map(
  Object.entries(REQUEST_TIMEOUTS_MS),
);

/**
 * The table lists every route whose handler declares a time limit, so a route
 * it does not list has declared none.
 */
const requestTimeoutOf = (route: string): RequestTimeout => {
  const ms = DECLARED_TIMEOUTS_MS.get(route);
  return ms === undefined ? { type: "default" } : { type: "declared", ms };
};

export const webApiClientOptions = {
  responseContract: liveBrowserResponseContract,
  schemaValidation:
    import.meta.env.DEV ||
    import.meta.env.MODE === "test" ||
    import.meta.env.NODE_ENV === "test"
      ? { mode: "strict" }
      : browserSchemaReporting,
  requestReplayRoutes: REPLAY_CAPABLE_ROUTES,
  requestTimeout: requestTimeoutOf,
  fetcher: createWebApiFetcher(sessionFetch),
  async onRequest() {
    await waitForSimulatedApiDelay();
  },
  headers: getApiRequestHeaders,
  async onScopedResponse({ response, scope }) {
    await reportUnhandledMeResponse(response, reportUserVisibleError);
    await observeActionAdmissionResponse(response, {
      // Only a refusal is announced here; the caller's own handler owns every
      // other failed response.
      notifyRefusal: (error) =>
        !isBackgroundRead(scope) &&
        actionAdmissionOutcome(error) !== undefined &&
        notifyUserError(error, getCoreTranslator()("errors.actionFailed")),
      captureError: (error) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "onResponse:failure",
          scope: { type: "request", ...scope },
        });
      },
    });
  },
} satisfies ApiClientOptions;

/** The whole API, from its origin: `apiClient.public.feedback`, `apiClient.v1`. */
export const apiClient = createApiClient<WebRoutes & GrantedReadRoutes>(
  import.meta.env.SSR ? externalApiOrigin() : browserApiBaseUrl(),
  webApiClientOptions,
);

/** The versioned API every product call goes through. */
export const api = apiClient.v1;

/** POST keeps the link credential out of URLs; the token authorizes a document read. */
export const invoiceLinkView = {
  route: INTERNAL_UI_TRANSPORT_ROUTES.invoiceLinkView,
  open: async (token: string) =>
    unwrapApiResponse(
      await apiClient.public["invoice-links"].view.post(
        { token },
        { fetch: { credentials: "omit" } },
      ),
    ),
} as const;

type InvoiceLinkDownloadOptions = Parameters<
  (typeof apiClient)["public"]["invoice-links"]["download"]["post"]
>[0];

/** The typed client decodes document media as a Blob, text, or ArrayBuffer. */
export const invoiceLinkDownload = {
  route: INTERNAL_UI_TRANSPORT_ROUTES.invoiceLinkDownload,
  open: async ({ token, file }: InvoiceLinkDownloadOptions) => {
    const response = await apiClient.public["invoice-links"].download.post(
      { token, file },
      { fetch: { credentials: "omit" } },
    );
    const content = unwrapApiResponse(response);
    if (content instanceof Blob) {
      return content;
    }
    if (typeof content === "string" || content instanceof ArrayBuffer) {
      return new Blob([content], {
        type:
          response.headers.get("content-type") ?? "application/octet-stream",
      });
    }
    return panic(
      "Invoice document transport returned an unexpected media body",
    );
  },
} as const;

/**
 * An email's unsubscribe link: the signed token alone, outside any session.
 * `kind` turns off email for the link's kind of notification, `all` for every
 * kind.
 */
export const emailUnsubscribe = {
  route: INTERNAL_UI_TRANSPORT_ROUTES.emailUnsubscribe,
  open: async (token: string, scope: "kind" | "all") =>
    unwrapApiResponse(
      await apiClient.public["email-unsubscribe"]({ token }).post(
        { scope },
        { fetch: { credentials: "omit" } },
      ),
    ),
} as const;

/** Browser dispatches to mounted internal routes; the API authorizes each request. */
export const mcpConnectorConnection = {
  route: INTERNAL_UI_TRANSPORT_ROUTES.mcpConnectorConnect,
  start: async (slug: string) =>
    unwrapApiResponse(await api.mcp.connectors({ slug }).connect.post({})),
} as const;

type SubmitChatConnectorReceiptOptions = {
  threadId: SafeId<"chatThread">;
  toolCallId: string;
  decision: ConnectConnectorDecision;
};

export const chatConnectorReceipt = {
  route: INTERNAL_UI_TRANSPORT_ROUTES.chatConnectorReceipt,
  submit: async ({
    threadId,
    toolCallId,
    decision,
  }: SubmitChatConnectorReceiptOptions) =>
    unwrapApiResponse(
      await api.chat
        .threads({ threadId })
        .connectors({ toolCallId })
        .post({ decision }),
    ),
} as const;
