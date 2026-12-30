import { Result } from "better-result";

import { telemetryErrorType } from "@/lib/analytics/error-diagnostics";
import { redactedStackOrigin } from "@/lib/analytics/stack-redaction";
import { APIError } from "@/lib/errors/api";
import type { documentStatus } from "@/ssr-response-status";

type SsrErrorReporterOptions = {
  captureError: (error: unknown) => void;
  writeDiagnostic: (line: string) => void;
};

// Renderer messages and request URLs can contain reader data, so a diagnostic
// names the error's class and stack frames and never its message.
const ORIGIN_LIMITS = { frames: 5, characters: 800 };
const UNKNOWN_ROUTE = "unknown";

type SsrRouteId = { readonly routeId: unknown };

/** The leaf match's route template, never the requested path. */
const routeTemplate = (match: SsrRouteId | undefined): string =>
  typeof match?.routeId === "string" ? match.routeId : UNKNOWN_ROUTE;

export const createSsrErrorReporter = ({
  captureError,
  writeDiagnostic,
}: SsrErrorReporterOptions) => {
  const diagnostic = (message: string, error: unknown, route: string) =>
    writeDiagnostic(
      `${JSON.stringify({
        severity: "ERROR",
        message,
        route,
        error: telemetryErrorType(error),
        ...(error instanceof Error &&
          error.cause !== undefined && {
            cause: telemetryErrorType(error.cause),
          }),
        origin: redactedStackOrigin(error, ORIGIN_LIMITS),
      })}\n`,
    );
  /** `matches` is empty while the router's matches are not known. */
  return (error: unknown, matches: readonly SsrRouteId[]) => {
    const route = routeTemplate(matches.at(-1));
    diagnostic("ssr.response_failed", error, route);
    const captured = Result.try({
      try: () => captureError(error),
      catch: (cause) => cause,
    });
    if (captured.isErr()) {
      diagnostic("ssr.telemetry_failed", captured.error, route);
    }
  };
};

const SERVER_ERROR_STATUS = 500;

type SsrRouteMatch = {
  readonly routeId: unknown;
  readonly status: string;
  readonly error?: unknown;
};

type SsrRouteFailure = {
  /** The matched route's template, never the requested path. */
  route: string;
  status: number;
} & (
  | {
      severity: "WARNING";
      message: "ssr.route_degraded";
    }
  | {
      severity: "ERROR";
      message: "ssr.route_failed";
      error: string;
      /** What the API read answered, when the failure is a refused API read. */
      upstreamStatus?: number;
      upstreamTransport?: string;
    }
);

/**
 * Why a rendered document left with a server-error status, or null when it did
 * not. The router answers 500 for a page whose loader threw, rendering the
 * route's error component instead of failing the request, so no exception
 * reaches the response path and the failure is visible only here.
 */
export const describeSsrRouteFailure = ({
  matches,
  status,
  source,
}: {
  matches: readonly SsrRouteMatch[];
} & ReturnType<typeof documentStatus>): SsrRouteFailure | null => {
  if (status < SERVER_ERROR_STATUS) {
    return null;
  }
  const failed = matches.find((match) => match.status === "error");
  const route = routeTemplate(failed ?? matches.at(-1));
  if (failed === undefined && source === "header") {
    return {
      severity: "WARNING",
      message: "ssr.route_degraded",
      route,
      status,
    };
  }
  const error = failed?.error;
  return {
    severity: "ERROR",
    message: "ssr.route_failed",
    route,
    status,
    error: failed === undefined ? "UnknownError" : telemetryErrorType(error),
    ...(APIError.is(error) && {
      upstreamStatus: error.status,
      ...(error.transportKind !== undefined && {
        upstreamTransport: error.transportKind,
      }),
    }),
  };
};

/** Writes one structured line for each document that leaves with a 5xx. */
export const createSsrRouteFailureReporter =
  ({ writeDiagnostic }: Pick<SsrErrorReporterOptions, "writeDiagnostic">) =>
  (options: Parameters<typeof describeSsrRouteFailure>[0]) => {
    const failure = describeSsrRouteFailure(options);
    if (failure === null) {
      return;
    }
    writeDiagnostic(`${JSON.stringify(failure)}\n`);
  };
