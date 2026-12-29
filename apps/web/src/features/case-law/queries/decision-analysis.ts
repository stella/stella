import { queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";
import * as v from "valibot";

import {
  CASE_LAW_ANALYSIS_FAILURE_CODES,
  CASE_LAW_ANALYSIS_UNAVAILABLE_CODES,
  type CaseLawAnalysisFailureCode as AnalysisFailureCode,
  caseLawAnalysisProgressSchema,
  type CaseLawAnalysisUnavailableCode,
} from "@stll/api-contract";
import { isFixedInAISettings } from "@stll/api-contract/ai-errors";
import type { AISettingsFailureKind } from "@stll/api-contract/ai-errors";
import {
  type ProviderDiagnostic,
  providerDiagnosticSchema,
} from "@stll/api-contract/provider-setup";
import {
  type DecisionAnalysis,
  parsePersistedDecisionAnalysis,
  type PersistedDecisionAnalysis,
} from "@stll/legal-ast/analysis";

import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import { sessionFetch } from "@/lib/account/session-fetch";
import { apiUrl } from "@/lib/api-url";
import { STALE_TIME } from "@/lib/consts";
import { parseDeterministicDate } from "@/lib/deterministic-date";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/** Whose AI key the failed run called the provider with. */
export type AnalysisFailureKey =
  { source: "organization"; provider: string } | { source: "platform" };

/**
 * Why the reader has no analysis: the server will not make one, the last run
 * failed (and how, with whose key), or the answer itself could not be read.
 */
export type AnalysisError =
  | { kind: "unavailable"; code: CaseLawAnalysisUnavailableCode }
  | {
      kind: "failed";
      code: AnalysisFailureCode;
      key: AnalysisFailureKey;
      providerDiagnostic?: ProviderDiagnostic;
      /** Set where the organization fixes the failure in its AI settings. */
      settingsFailure?: AISettingsFailureKind;
      /** The time before which the server starts no new run, retry included. */
      retryAt?: Date;
    }
  | { kind: "unreadable" };

type AnalysisResponse =
  | { status: "done"; analysis: DecisionAnalysis }
  | { status: "generating"; tree: DecisionAnalysis["tree"] }
  | { status: "error"; error: AnalysisError };

export type AnalysisQueryResult =
  | { kind: "done"; analysis: DecisionAnalysis }
  | { kind: "generating"; tree: DecisionAnalysis["tree"] }
  | { kind: "error"; error: AnalysisError };

const POLL_INTERVAL_MS = 2000;

/**
 * How long a finished analysis is shown before it is asked again: the
 * longest time the server's own caches serve a decision whose text was
 * withdrawn (`DECISION_TEXT_BOUNDED_DELAYS` in the API).
 */
export const DONE_ANALYSIS_FRESH_MS = STALE_TIME.FIVE.MINUTES;

const UNREADABLE: AnalysisError = { kind: "unreadable" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isMember = <T extends string>(
  members: readonly T[],
  value: unknown,
): value is T => members.some((member) => member === value);

const completeAnalysis = (
  analysis: PersistedDecisionAnalysis | null,
): DecisionAnalysis | null =>
  analysis !== null && !("status" in analysis) ? analysis : null;

const parseFailureKey = (value: unknown): AnalysisFailureKey | null => {
  if (!isRecord(value)) {
    return null;
  }
  const source = value["source"];
  if (source === "platform") {
    return { source: "platform" };
  }
  const provider = value["provider"];
  return source === "organization" &&
    typeof provider === "string" &&
    provider.length > 0
    ? { source: "organization", provider }
    : null;
};

/**
 * The error a response names, read deliberately: an unknown code or a failure
 * without its key is unreadable, never a guess at one of the known messages.
 */
const parseAnalysisError = (value: Record<string, unknown>): AnalysisError => {
  const code = value["code"];
  if (isMember(CASE_LAW_ANALYSIS_UNAVAILABLE_CODES, code)) {
    return { kind: "unavailable", code };
  }
  if (isMember(CASE_LAW_ANALYSIS_FAILURE_CODES, code)) {
    const key = parseFailureKey(value["key"]);
    const retryAt = parseRetryAt(value["retryAt"]);
    if (key === null || retryAt === null) {
      return UNREADABLE;
    }
    const settingsFailure = value["settingsFailure"];
    const failed = {
      kind: "failed",
      code,
      key,
      ...(isFixedInAISettings(settingsFailure) ? { settingsFailure } : {}),
      ...(retryAt === undefined ? {} : { retryAt }),
    } as const;
    const diagnostic = value["providerDiagnostic"];
    if (diagnostic === undefined) {
      return failed;
    }
    const parsed = v.safeParse(providerDiagnosticSchema, diagnostic);
    return parsed.success
      ? { ...failed, providerDiagnostic: parsed.output }
      : UNREADABLE;
  }
  return UNREADABLE;
};

/** A failure's retry time: absent, a valid ISO instant, or unreadable (null). */
const parseRetryAt = (value: unknown): Date | undefined | null => {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === "string" ? parseDeterministicDate(value) : null;
};

export const parseAnalysisResponse = (
  value: unknown,
): AnalysisResponse | null => {
  if (!isRecord(value)) {
    return null;
  }

  const status = value["status"];

  if (status === "done") {
    const analysis = completeAnalysis(
      parsePersistedDecisionAnalysis(value["analysis"]),
    );
    return analysis === null ? null : { status: "done", analysis };
  }

  if (status === "generating") {
    const parsed = v.safeParse(caseLawAnalysisProgressSchema, value);
    return parsed.success
      ? { status: "generating", tree: parsed.output.partialTree }
      : null;
  }

  if (status === "error") {
    return { status: "error", error: parseAnalysisError(value) };
  }

  return null;
};

/** A settled result is final until the reader asks again; polling stops. */
export const isTerminalAnalysisResult = (
  result: AnalysisQueryResult | undefined,
): boolean => result?.kind === "done" || result?.kind === "error";

const queryResultOf = (
  parsed: AnalysisResponse | null,
): AnalysisQueryResult => {
  if (parsed === null) {
    return { kind: "error", error: UNREADABLE };
  }
  switch (parsed.status) {
    case "done":
      return { kind: "done", analysis: parsed.analysis };
    case "generating":
      return { kind: "generating", tree: parsed.tree };
    case "error":
      return { kind: "error", error: parsed.error };
    default:
      parsed satisfies never;
      return panic("Unhandled analysis response");
  }
};

/**
 * The AI analysis of one decision: the only place the reader holds it, as the
 * public decision read never carries it. The read is authenticated and asking
 * it starts a run when none is stored, so a caller enables it only once the
 * reader has taken the run up; a route loader must not prefetch it.
 *
 * Its own key root, apart from the public decision reads, so invalidating or
 * refetching those never touches a finished analysis. The key carries the
 * version of the decision the reader holds: a finished analysis is final for
 * that version only, since a re-parse renumbers the blocks its anchors name.
 * A decision read at a new version asks again; the server answers the stored
 * analysis while it still matches the document, and runs anew when not.
 */
export type DecisionAnalysisKey = {
  decisionId: string;
  /**
   * The decision's `updatedAt` as the public read answered it. Kept as given:
   * the public API supplies the ISO string used by the query key.
   */
  decisionUpdatedAt: PublicCaseLawDecision["updatedAt"];
};

/**
 * `retry` asks for a new run after a failed one. A plain read keeps answering
 * the failure, so polling never restarts the run that just failed; the
 * reader's explicit Retry fetches this same query with `retry`, and its answer
 * (normally `generating`) replaces the cached failure, resuming polling. It
 * travels in the query's `meta`, not its key: both reads hold the one
 * analysis, and the observer's own next poll reads plainly again.
 */
export const decisionAnalysisOptions = ({
  decisionId,
  decisionUpdatedAt,
  retry = false,
}: DecisionAnalysisKey & { retry?: boolean }) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        "case-law-decision-analysis",
        decisionId,
        { decisionUpdatedAt },
      ],
      meta: { retry },
      queryFn: async ({ meta, signal }): Promise<AnalysisQueryResult> => {
        const path: `/${string}` = `/case/decisions/${decisionId}/analysis`;
        const response = await sessionFetch(
          apiUrl(meta?.["retry"] === true ? `${path}?retry=true` : path),
          {
            signal,
            timeoutMs: 15_000,
          },
        );
        const data: unknown = await response.json();
        return queryResultOf(parseAnalysisResponse(data));
      },
      // A finished analysis is asked again once its freshness ends, so one
      // whose decision's text was withdrawn meanwhile is not held on screen.
      refetchInterval: ({ state }) => {
        if (state.data?.kind === "done") {
          return DONE_ANALYSIS_FRESH_MS;
        }
        return isTerminalAnalysisResult(state.data) ? false : POLL_INTERVAL_MS;
      },
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      // A run in flight or a failed one is asked again on the next poll or
      // retry; a finished one after its freshness.
      staleTime: ({ state }) =>
        state.data?.kind === "done" ? DONE_ANALYSIS_FRESH_MS : 0,
      // Held past the reader leaving the decision, so coming back to it draws
      // the analysis without asking again.
      gcTime: STALE_TIME.FIVETEEN.MINUTES,
    }),
    { type: "no-live-refresh" },
  );
