import type { AIErrorKind } from "@stll/api-contract";
import type {
  FeedbackArea,
  FeedbackKind,
  FeedbackVia,
} from "@stll/api-contract/feedback";

import type { CustomerDistinctId } from "@/api/lib/auth/principal-audience";
import type { SafeId } from "@/api/lib/branded-types";
import type { ResolvedTanStackTextModelInfo } from "@/api/lib/chat/tanstack-ai-model-info";
import type { ReleaseFailureEventProperties } from "@/api/lib/observability/release-failure-contract";
import { RELEASE_FAILURE_EVENT } from "@/api/lib/observability/release-failure-contract";
import type { McpMode, McpTransport } from "@/api/mcp/constants";
import type { McpErrorCode } from "@/api/mcp/error-codes";
import type { McpCredentialType } from "@/api/mcp/session";

export const SERVER_ANALYTICS_EVENTS = {
  aiGeneration: "$ai_generation",
  aiGenerationAttemptFailed: "ai_generation_attempt_failed",
  aiGenerationCancelled: "ai_generation_cancelled",
  aiGenerationCompleted: "ai_generation_completed",
  aiGenerationFailed: "ai_generation_failed",
  exception: "$exception",
  feedbackReportSubmitted: "feedback_report_submitted",
  mcpSessionInitialized: "mcp_session_initialized",
  chatToolCalled: "chat_tool_called",
  mcpToolCalled: "mcp_tool_called",
  releaseFailureWindow: RELEASE_FAILURE_EVENT,
} as const;

export type AnalyticsPrimitive = boolean | number | string;

export type TokenBucket = "0_1k" | "1k_5k" | "5k_20k" | "20k_plus";
export type LatencyBucket = "0_2s" | "2_10s" | "10_30s" | "30s_plus";
export type CountBucket = "0" | "1" | "2_3" | "4_plus";
type ModelKeySource = ResolvedTanStackTextModelInfo["keySource"] | "unknown";
export type AIFailureReason =
  | "auth"
  | "byok_quota"
  | "configuration"
  | "provider"
  | "rate_limit"
  | "timeout"
  | "unknown"
  | "validation";

export type SafeAIAnalyticsMetadata = {
  content_type?: AnalyticsPrimitive;
  feature_area?: AnalyticsPrimitive;
  file_count?: AnalyticsPrimitive;
  // Corpus jurisdiction of the underlying legal content (`CZE`, `EU`, ...);
  // an event property rather than a group because it is a closed enum, not
  // an entity with a profile.
  jurisdiction?: AnalyticsPrimitive;
  language?: AnalyticsPrimitive;
  organization_id?: AnalyticsPrimitive;
  page_number?: AnalyticsPrimitive;
  property_count?: AnalyticsPrimitive;
  result_count?: AnalyticsPrimitive;
  workspace_id?: AnalyticsPrimitive;
};

type AIModelTelemetryProperties = {
  feature: string;
  model: string;
  model_key_source: ModelKeySource;
  provider: string;
  region?: string;
};

type AIGenerationCompletedProperties = Partial<AIModelTelemetryProperties> &
  SafeAIAnalyticsMetadata & {
    /** The sends the request took, the answering one included. */
    attempts: number;
    feature: string;
    latency_bucket: LatencyBucket;
    tool_count_bucket: CountBucket;
    // The token buckets are absent when the provider reported no usage.
    input_tokens_bucket?: TokenBucket;
    output_tokens_bucket?: TokenBucket;
    total_tokens_bucket?: TokenBucket;
  };

/** One failure of a model request or of one of its sends. */
export type AIGenerationFailureProperties = SafeAIAnalyticsMetadata & {
  error_message?: string;
  error_message_kind?: "non_standard";
  error_type: string;
  failure_reason: AIFailureReason;
  /**
   * The classified kind (`classifyAIError`): what the failure was, where
   * `failure_reason` only says which side it came from. Typed, so it survives
   * the message sanitizer that drops provider text.
   */
  failure_kind: AIErrorKind;
  /** The provider's HTTP status, when the failure carried one. */
  provider_status?: string;
  feature: string;
  latency_bucket?: LatencyBucket;
  model?: string;
  model_key_source?: ModelKeySource;
  provider?: string;
  region?: string;
};

/**
 * Where a request's failure was recorded: by the model run whose send ended
 * the request, which knows how many sends it took, or outside any run (a
 * refusal before the first send, a caller's own catch).
 */
export type AIGenerationFailureOrigin =
  | { failure_origin: "model_run"; attempts: number }
  | { failure_origin: "outside_run" };

/** A request that failed: one event per request, never per send. */
type AIGenerationFailedProperties = AIGenerationFailureProperties &
  AIGenerationFailureOrigin;

/**
 * A request its caller cancelled (the run's abort signal fired) before it
 * answered or failed: not a failure, but still the request's one terminal
 * record.
 */
type AIGenerationCancelledProperties = SafeAIAnalyticsMetadata & {
  /** The sends the request took, the cancelled one included. */
  attempts: number;
  feature: string;
  latency_bucket: LatencyBucket;
  model?: string;
  model_key_source?: ModelKeySource;
  provider?: string;
  region?: string;
};

/** A send that failed and was sent again; its request goes on. */
type AIGenerationAttemptFailedProperties = AIGenerationFailureProperties & {
  /** The failed send's position in its request, from 1. */
  attempt: number;
};

/**
 * Which client opened an MCP session, from the `initialize` handshake. The
 * name and version are caller-reported, so they are capped and type-checked
 * before they reach telemetry (see `mcp/client-identity.ts`). Every event
 * carries a name, falling back to `unspecified`, so the count of events is the
 * count of handshakes; an unreported version is left out rather than invented.
 */
export type McpSessionInitializedProperties = {
  client_name: string;
  client_version?: string;
  ui_apps_supported: boolean;
  ui_apps_mime_types: string[];
  credential_type: McpCredentialType | "unspecified";
  mode: McpMode;
};

type McpToolCalledBaseProperties = {
  slot_wait_ms?: number;
  tool: string;
  mode: McpMode;
  duration_ms: number;
  credential_type: McpCredentialType | "unspecified";
  transport: McpTransport;
};

export type McpInternalErrorClass = "timeout" | "upstream" | "unknown";

/** Metadata-only contract for a single observed MCP tool invocation. */
export type McpToolCalledProperties = McpToolCalledBaseProperties &
  (
    | { outcome: "ok" | "tool_error" }
    | { outcome: "refused"; error_code: McpErrorCode | "unknown" }
    | { outcome: "internal_error"; error_class: McpInternalErrorClass }
  );

/**
 * Metadata-only contract for a tool a chat turn called: `model` for a call the
 * model made, `script` for a read its script made. A tool stella does not own
 * is named by its kind alone.
 */
export type ChatToolCalledProperties = {
  tool: string;
  caller: "model" | "script";
};

/**
 * What happened to one delivery channel for one report. Not a boolean: a
 * deployment with no GitHub token, a channel that was never tried because the
 * report duplicated an earlier one, and a channel that was tried and refused
 * are three different facts.
 */
export type FeedbackDeliveryOutcome =
  "delivered" | "failed" | "not_configured" | "skipped_duplicate";

/**
 * One filed report, as telemetry. Content never appears here: the event says
 * what kind of report was filed about which area, through which entry point,
 * how much the sanitizer removed, and where it went.
 */
export type FeedbackReportSubmittedProperties = {
  kind: FeedbackKind;
  area: FeedbackArea;
  via: FeedbackVia;
  redactions: number;
  deduplicated: boolean;
  email_delivery: FeedbackDeliveryOutcome;
  github_delivery: FeedbackDeliveryOutcome;
};

type ExceptionListEntry = {
  mechanism: { handled: boolean; synthetic: boolean; type: string };
  type: string;
  value: string;
};

export type ExceptionProperties = {
  [key: string]: ExceptionListEntry[] | string | undefined;
  $exception_level: string;
  $exception_list: ExceptionListEntry[];
  $exception_type: string;
  organization_id?: string;
  session_id?: string;
};

type DebugAIProperties = Record<string, unknown>;

// PostHog group attachment. `organization` is the only group type; it must
// match the browser adapter's `posthog.group` call so client and server
// events aggregate under the same group.
type ServerAnalyticsGroups = {
  organization: string;
};

type ServerAnalyticsCaptureBase = {
  distinctId: string;
  groups?: ServerAnalyticsGroups;
};

export type ServerAnalyticsCaptureParams = ServerAnalyticsCaptureBase &
  (
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.aiGeneration;
        properties: DebugAIProperties;
      }
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.aiGenerationAttemptFailed;
        properties: AIGenerationAttemptFailedProperties;
      }
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.aiGenerationCancelled;
        properties: AIGenerationCancelledProperties;
      }
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.aiGenerationCompleted;
        properties: AIGenerationCompletedProperties;
      }
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.aiGenerationFailed;
        properties: AIGenerationFailedProperties;
      }
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.exception;
        properties: ExceptionProperties;
      }
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.feedbackReportSubmitted;
        properties: FeedbackReportSubmittedProperties;
      }
    | {
        // Product usage: only a principal classified as a customer may send
        // it (`principal-audience.ts`).
        distinctId: CustomerDistinctId;
        event: typeof SERVER_ANALYTICS_EVENTS.mcpSessionInitialized;
        properties: McpSessionInitializedProperties;
      }
    | {
        distinctId: CustomerDistinctId;
        event: typeof SERVER_ANALYTICS_EVENTS.chatToolCalled;
        properties: ChatToolCalledProperties;
      }
    | {
        distinctId: CustomerDistinctId;
        event: typeof SERVER_ANALYTICS_EVENTS.mcpToolCalled;
        properties: McpToolCalledProperties;
      }
    | {
        event: typeof SERVER_ANALYTICS_EVENTS.releaseFailureWindow;
        properties: ReleaseFailureEventProperties;
      }
  );

// Group-profile properties for an organization; each is upserted by the
// code path that owns the state it mirrors (creation/rename for `name`,
// settings for jurisdictions). `groupIdentify` merges properties into the
// existing profile, so a caller sends only the keys it owns.
type OrganizationGroupProperties = {
  name: string;
  practice_jurisdictions: string[];
  primary_jurisdiction: string | null;
};

export type OrganizationGroupIdentifyParams = {
  organizationId: SafeId<"organization">;
  properties: Partial<OrganizationGroupProperties>;
};

export type ServerAnalytics = {
  capture: (params: ServerAnalyticsCaptureParams) => void;
  /** Upsert the organization group profile in PostHog. */
  identifyOrganizationGroup: (params: OrganizationGroupIdentifyParams) => void;
  /**
   * Flush queued events. Never rejects: a provider reports its own failed
   * deliveries. No-op for providers without a queue.
   */
  flush: () => Promise<void>;
};
