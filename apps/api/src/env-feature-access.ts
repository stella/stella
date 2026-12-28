import { panic, Result } from "better-result";
import * as v from "valibot";

import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { TimeoutError } from "@stll/concurrency/with-timeout";
import { classifyFailure } from "@stll/errors";
import { ParameterStoreError, readParameter } from "@stll/parameter-store";

import { envBase } from "@/api/env-base";
import type { FeatureAccessGrants } from "@/api/lib/feature-access/grants-schema";
import { featureAccessGrantsEnvSchema } from "@/api/lib/feature-access/grants-schema";
import { startNonOverlappingInterval } from "@/api/lib/non-overlapping-interval";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { withTimeout } from "@/api/lib/with-timeout";
import { isLocalDevOpen, isLocalTestRun } from "@/api/runtime-mode";

/** Metadata polling bounds grant propagation without adding work to requests. */
const FEATURE_ACCESS_REFRESH_INTERVAL_MS = 60_000;
const FEATURE_ACCESS_REFRESH_TIMEOUT_MS = 5000;
/** Unreachable refreshes without a success between them that make an outage lasting. */
export const FEATURE_ACCESS_SUSTAINED_FAILURES = 5;
const FEATURE_ACCESS_REFRESH_FAILED_SINK = failureSink({
  event: "feature_access.refresh_failed",
  expected: [],
});

export type FeatureAccessGrantsState = Readonly<{
  grants: FeatureAccessGrants;
  /** Null only when grants came from the process environment rather than SSM. */
  version: number | null;
}>;

type FeatureAccessGrantSource = {
  readValue: (signal: AbortSignal) => Promise<{ raw: string; version: number }>;
  readVersion: (signal: AbortSignal) => Promise<number>;
};

type UnreachableError = TimeoutError | ParameterStoreError;

type RefreshFailure =
  | { type: "refused"; error: unknown }
  | { type: "unreachable"; error: UnreachableError }
  | { type: "unreachable-sustained"; error: UnreachableError };

type CreateFeatureAccessGrantsOwnerOptions = {
  initial: FeatureAccessGrantsState;
  onRefreshFailure: (failure: RefreshFailure) => void;
  source: FeatureAccessGrantSource;
  scheduleTimeout?: ScheduleTimeout | undefined;
};

/**
 * A refresh that ran out of its own deadline, or found the parameter store
 * unreachable, keeps the last committed grants and is retried on the next
 * tick. A refusal or a missing parameter keeps its default grade.
 */
const isUnreachable = (error: unknown): error is UnreachableError =>
  TimeoutError.is(error) ||
  (ParameterStoreError.is(error) &&
    (error.reason === "timeout" || error.reason === "unavailable"));

const isNewerParameterVersion = (
  candidate: number,
  committed: number | null,
): boolean => committed === null || candidate > committed;

export const createFeatureAccessGrantsOwner = ({
  initial,
  onRefreshFailure,
  source,
  scheduleTimeout,
}: CreateFeatureAccessGrantsOwnerOptions) => {
  let current = initial;
  let unreachableRefreshes = 0;
  let refusalReported = false;

  const read = (): FeatureAccessGrantsState => current;
  // Each kind of failure is reported once until a refresh succeeds. A lasting
  // outage keeps revoked grants in force, so it is reported again as sustained.
  const reportFailure = (error: unknown): void => {
    if (!isUnreachable(error)) {
      if (!refusalReported) {
        refusalReported = true;
        onRefreshFailure({ type: "refused", error });
      }
      return;
    }
    unreachableRefreshes += 1;
    if (unreachableRefreshes === 1) {
      onRefreshFailure({ type: "unreachable", error });
    } else if (unreachableRefreshes === FEATURE_ACCESS_SUSTAINED_FAILURES) {
      onRefreshFailure({ type: "unreachable-sustained", error });
    }
  };
  const refresh = async (): Promise<void> => {
    const refreshed = await Result.tryPromise({
      try: async () =>
        withTimeout(
          async (signal) => {
            const version = await source.readVersion(signal);
            if (!isNewerParameterVersion(version, current.version)) {
              return null;
            }
            const loaded = await source.readValue(signal);
            if (!isNewerParameterVersion(loaded.version, current.version)) {
              return null;
            }
            return {
              parsed: v.parse(featureAccessGrantsEnvSchema, loaded.raw),
              version: loaded.version,
            };
          },
          {
            label: "feature_access.refresh",
            timeoutMs: FEATURE_ACCESS_REFRESH_TIMEOUT_MS,
            scheduleTimeout,
          },
        ),
      catch: (error) => error,
    });
    if (refreshed.isErr()) {
      reportFailure(refreshed.error);
      return;
    }
    unreachableRefreshes = 0;
    refusalReported = false;
    if (refreshed.value === null) {
      return;
    }
    const { parsed, version } = refreshed.value;
    // Another refresh may have committed while this parameter read was in flight.
    if (!isNewerParameterVersion(version, current.version)) {
      return;
    }
    if (parsed.unknownGrantCount > 0) {
      logger.error("feature_access.unknown_grant", {
        "feature_access.unknown_grant_count": parsed.unknownGrantCount,
      });
    }
    // The timeout boundary also excludes reads that finish after their deadline.
    current = Object.freeze({ grants: parsed.grants, version });
  };

  return { read, refresh };
};

if (envBase.API_FEATURE_ACCESS_GRANTS.unknownGrantCount > 0) {
  logger.error("feature_access.unknown_grant", {
    "feature_access.unknown_grant_count":
      envBase.API_FEATURE_ACCESS_GRANTS.unknownGrantCount,
  });
}

let featureAccessGrantsState: FeatureAccessGrantsState = Object.freeze({
  grants: envBase.API_FEATURE_ACCESS_GRANTS.grants,
  version: null,
});

/** Synchronous hot-path read of grants and their source version. */
export const readFeatureAccessGrants = (): FeatureAccessGrantsState =>
  featureAccessGrantsState;

/** Open local replacement, including fixtures exercising strict access decisions. */
const replaceFeatureAccessGrants = (grants: FeatureAccessGrants): void => {
  featureAccessGrantsState = Object.freeze({ grants, version: null });
};

/** Grant configuration shared by every authenticated database entrypoint. */
export const envFeatureAccess = {
  get API_FEATURE_ACCESS_GRANTS() {
    return readFeatureAccessGrants().grants;
  },
  set API_FEATURE_ACCESS_GRANTS(grants: FeatureAccessGrants) {
    if (!isLocalDevOpen() && !isLocalTestRun()) {
      panic(
        "Feature access grants cannot be replaced outside local test or development runs",
      );
    }
    replaceFeatureAccessGrants(grants);
  },
};
if (!isLocalDevOpen() && !isLocalTestRun()) {
  Object.freeze(envFeatureAccess);
}

const createSsmGrantSource = (
  parameterName: string,
): FeatureAccessGrantSource => ({
  // Ciphertext reads expose the version without requiring decryption.
  readVersion: async (signal) => {
    const result = await readParameter({
      name: parameterName,
      decryption: "disabled",
      signal,
    });
    if (result.isErr()) {
      throw result.error;
    }
    return result.value.version;
  },
  readValue: async (signal) => {
    const result = await readParameter({
      name: parameterName,
      decryption: "enabled",
      signal,
    });
    if (result.isErr()) {
      throw result.error;
    }
    const parameter = result.value;
    return { raw: parameter.value, version: parameter.version };
  },
});

type StartFeatureAccessGrantsRefreshOptions = {
  parameterName?: string;
  source?: FeatureAccessGrantSource;
  scheduleTimeout?: ScheduleTimeout;
};

/** Loads configured grants before returning, then starts periodic refresh; null when off. */
export const startFeatureAccessGrantsRefresh = async ({
  parameterName = envBase.API_FEATURE_ACCESS_GRANTS_SSM_PARAMETER_NAME,
  source,
  scheduleTimeout,
}: StartFeatureAccessGrantsRefreshOptions = {}): Promise<
  (() => Promise<void>) | null
> => {
  if (parameterName === undefined) {
    return null;
  }
  const owner = createFeatureAccessGrantsOwner({
    initial: featureAccessGrantsState,
    onRefreshFailure: ({ type, error }) => {
      observeFailure(
        type === "refused"
          ? error
          : classifyFailure(error, "upstream_unavailable"),
        {
          sink: FEATURE_ACCESS_REFRESH_FAILED_SINK,
          ctx: ParameterStoreError.is(error)
            ? { parameterStoreReason: error.reason }
            : undefined,
          escalation:
            type === "unreachable-sustained" ? "sustained" : undefined,
        },
      );
    },
    source: source ?? createSsmGrantSource(parameterName),
    scheduleTimeout,
  });

  await owner.refresh();
  featureAccessGrantsState = owner.read();

  return startNonOverlappingInterval({
    initialDelayMs: FEATURE_ACCESS_REFRESH_INTERVAL_MS,
    intervalMs: FEATURE_ACCESS_REFRESH_INTERVAL_MS,
    onError: (error) => {
      panic(
        `Feature access refresh escaped its failure boundary: ${String(error)}`,
      );
    },
    run: async () => {
      await owner.refresh();
      featureAccessGrantsState = owner.read();
    },
  });
};
