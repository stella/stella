import { describe, expect, jest, spyOn, test } from "bun:test";

import { ParameterStoreError } from "@stll/parameter-store";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { useFakeTimers } from "@stll/test-kit";

import {
  createFeatureAccessGrantsOwner,
  envFeatureAccess,
  FEATURE_ACCESS_SUSTAINED_FAILURES,
  readFeatureAccessGrants,
  startFeatureAccessGrantsRefresh,
} from "@/api/env-feature-access";
import type { FeatureAccessGrants } from "@/api/lib/feature-access/grants-schema";
import { resetFailureObservationsForTesting } from "@/api/lib/observability/failure-shadow";
import { logger } from "@/api/lib/observability/logger";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";

const ORGANIZATION_ID = "org_12345678901234567890123456789012";
const initialGrants = {} satisfies FeatureAccessGrants;
const updatedGrants = {
  "legal-lists": [{ type: "organization", organizationId: ORGANIZATION_ID }],
} as const satisfies FeatureAccessGrants;

class FakeSsmClient {
  version = 1;
  raw = JSON.stringify(initialGrants);
  versionChecks = 0;
  valueReads = 0;
  error: Error | null = null;

  readonly source = {
    readVersion: async (): Promise<number> => {
      this.versionChecks += 1;
      if (this.error !== null) {
        throw this.error;
      }
      return this.version;
    },
    readValue: async (): Promise<{ raw: string; version: number }> => {
      this.valueReads += 1;
      if (this.error !== null) {
        throw this.error;
      }
      return { raw: this.raw, version: this.version };
    },
  };
}

const createOwner = (client: FakeSsmClient, failures: unknown[]) =>
  createFeatureAccessGrantsOwner({
    initial: { grants: initialGrants, version: 1 },
    onRefreshFailure: (failure) => {
      failures.push(failure);
    },
    source: client.source,
  });

test("the server awaits initial grants before exposing requests", async () => {
  // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the order shows only while startServer runs, and that opens the real database, storage and port
  const server = await Bun.file(new URL("server.ts", import.meta.url)).text();
  expect(server).toMatch(
    /await startFeatureAccessGrantsRefresh\(\);[\s\S]*?\n {2}const server = Bun\.serve\(/u,
  );
});

test("the server closes its grants refresh with background workers", async () => {
  // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the shutdown belongs to a running startServer, and that opens the real database, storage and port
  const server = await Bun.file(new URL("server.ts", import.meta.url)).text();
  expect(server).toMatch(
    /const stopFeatureAccessGrantsRefresh =\s*await startFeatureAccessGrantsRefresh\(\);/u,
  );
  expect(server).toMatch(
    /closeBackgroundWorkers: async \(\) => \{\s*await stopFeatureAccessGrantsRefresh\?\.\(\);\s*await backgroundWorkers\.close\(\);/u,
  );
});

test("fixtures in tests can replace the snapshot while exercising strict access", () => {
  const initial = readFeatureAccessGrants();
  const restore = setRuntimeModeForTesting({ mode: RUNTIME_MODE.strict });
  try {
    envFeatureAccess.API_FEATURE_ACCESS_GRANTS = updatedGrants;
    expect(readFeatureAccessGrants()).toEqual({
      grants: updatedGrants,
      version: null,
    });
    expect(envFeatureAccess.API_FEATURE_ACCESS_GRANTS).toBe(updatedGrants);
  } finally {
    restore();
    envFeatureAccess.API_FEATURE_ACCESS_GRANTS = initial.grants;
  }
});

describe("feature access grant refresh", () => {
  test.each([
    { name: "revoked", grants: initialGrants },
    { name: "unchanged", grants: updatedGrants },
  ])(
    "startup publishes $name SSM grants before returning",
    async ({ grants }) => {
      const previous = readFeatureAccessGrants();
      envFeatureAccess.API_FEATURE_ACCESS_GRANTS = updatedGrants;
      const client = new FakeSsmClient();
      client.raw = JSON.stringify(grants);
      const stop = await startFeatureAccessGrantsRefresh({
        parameterName: "test-grants",
        source: client.source,
      });
      try {
        expect(readFeatureAccessGrants()).toEqual({ grants, version: 1 });
        expect(client.valueReads).toBe(1);
      } finally {
        await stop?.();
        envFeatureAccess.API_FEATURE_ACCESS_GRANTS = previous.grants;
      }
    },
  );

  test("unreachable SSM retains environment grants and reports startup failure", async () => {
    const previous = readFeatureAccessGrants();
    envFeatureAccess.API_FEATURE_ACCESS_GRANTS = updatedGrants;
    const client = new FakeSsmClient();
    client.error = new Error("SSM unavailable");
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    const stop = await startFeatureAccessGrantsRefresh({
      parameterName: "test-grants",
      source: client.source,
    });
    try {
      expect(readFeatureAccessGrants()).toEqual({
        grants: updatedGrants,
        version: null,
      });
      expect(errors.mock.calls).toEqual([
        [
          "feature_access.refresh_failed",
          expect.objectContaining({
            "error.type": "Error",
            "failure.policy": "grade",
          }),
        ],
      ]);
    } finally {
      await stop?.();
      errors.mockRestore();
      envFeatureAccess.API_FEATURE_ACCESS_GRANTS = previous.grants;
    }
  });

  test("a parameter-store refusal reports only its typed reason", async () => {
    const previous = readFeatureAccessGrants();
    const refusal = new ParameterStoreError({
      message: "private provider response",
      reason: "access_denied",
    });
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    const stop = await startFeatureAccessGrantsRefresh({
      parameterName: "test-grants",
      source: {
        readVersion: async () => {
          throw refusal;
        },
        readValue: async () => {
          throw new Error("unexpected value read");
        },
      },
    });
    try {
      expect(readFeatureAccessGrants()).toEqual(previous);
      expect(errors.mock.calls).toEqual([
        [
          "feature_access.refresh_failed",
          expect.objectContaining({
            "error.type": "ParameterStoreError",
            "failure.grade": "defect",
            "failure.policy": "grade",
            "failure.reason": "tagged_failure",
            parameterStoreReason: "access_denied",
          }),
        ],
      ]);
      expect(JSON.stringify(errors.mock.calls)).not.toContain(
        "private provider response",
      );
    } finally {
      await stop?.();
      errors.mockRestore();
    }
  });

  test("a stalled initial read releases startup within five seconds and cannot publish late grants", async () => {
    using _timers = useFakeTimers();
    const started = Promise.withResolvers<undefined>();
    const previous = readFeatureAccessGrants();
    envFeatureAccess.API_FEATURE_ACCESS_GRANTS = updatedGrants;
    const late = Promise.withResolvers<{ raw: string; version: number }>();
    const lateReadSettled = Promise.withResolvers<undefined>();
    let requestSignal: AbortSignal | undefined;
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    const warnings = spyOn(logger, "warn").mockImplementation(() => {});
    let stop: (() => Promise<void>) | null | undefined;
    const pending = startFeatureAccessGrantsRefresh({
      parameterName: "test-grants",
      source: {
        readVersion: async () => 1,
        readValue: async (signal) => {
          requestSignal = signal;
          started.resolve(undefined);
          try {
            return await late.promise;
          } finally {
            lateReadSettled.resolve(undefined);
          }
        },
      },
    }).then((cleanup) => {
      stop = cleanup;
      return cleanup;
    });
    try {
      await started.promise;
      await jest.advanceTimersByTimeAsync(4999);
      expect(stop).toBeUndefined();
      expect(requestSignal?.aborted).toBe(false);
      expect(jest.getTimerCount()).toBe(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(requestSignal?.aborted).toBe(true);
      await pending;
      // The failure counter starts its own flush timer on its first observation.
      resetFailureObservationsForTesting();
      // Startup has handed off to the periodic refresh.
      expect(jest.getTimerCount()).toBe(1);
      expect(readFeatureAccessGrants()).toEqual({
        grants: updatedGrants,
        version: null,
      });
      expect(errors.mock.calls).toEqual([]);
      expect(warnings.mock.calls).toEqual([
        [
          "feature_access.refresh_failed",
          expect.objectContaining({
            "error.type": "TimeoutError",
            "failure.grade": "transient",
            "failure.policy": "grade",
            "failure.reason": "upstream_unavailable",
          }),
        ],
      ]);
      expect(stop).toBeFunction();
      late.resolve({ raw: JSON.stringify(initialGrants), version: 1 });
      await lateReadSettled.promise;
      expect(readFeatureAccessGrants()).toEqual({
        grants: updatedGrants,
        version: null,
      });
    } finally {
      await stop?.();
      errors.mockRestore();
      warnings.mockRestore();
      envFeatureAccess.API_FEATURE_ACCESS_GRANTS = previous.grants;
    }
    expect(jest.getTimerCount()).toBe(0);
  });

  test("an unreachable parameter store grades as a transient upstream failure", async () => {
    const previous = readFeatureAccessGrants();
    const timeout = new ParameterStoreError({
      message: "Parameter store read timed out",
      reason: "timeout",
    });
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    const warnings = spyOn(logger, "warn").mockImplementation(() => {});
    const stop = await startFeatureAccessGrantsRefresh({
      parameterName: "test-grants",
      source: {
        readVersion: async () => {
          throw timeout;
        },
        readValue: async () => {
          throw new Error("unexpected value read");
        },
      },
    });
    try {
      expect(readFeatureAccessGrants()).toEqual(previous);
      expect(errors.mock.calls).toEqual([]);
      expect(warnings.mock.calls).toEqual([
        [
          "feature_access.refresh_failed",
          expect.objectContaining({
            "error.type": "ParameterStoreError",
            "failure.grade": "transient",
            "failure.reason": "upstream_unavailable",
            parameterStoreReason: "timeout",
          }),
        ],
      ]);
    } finally {
      await stop?.();
      errors.mockRestore();
      warnings.mockRestore();
    }
  });

  test("unknown refreshed grants report only their count once per version", async () => {
    const client = new FakeSsmClient();
    const owner = createOwner(client, []);
    client.version = 2;
    client.raw = JSON.stringify({
      ...updatedGrants,
      "unknown-feature": updatedGrants["legal-lists"],
    });
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    try {
      await owner.refresh();
      await owner.refresh();
      expect(owner.read()).toEqual({ grants: updatedGrants, version: 2 });
      expect(errors.mock.calls).toEqual([
        [
          "feature_access.unknown_grant",
          {
            "feature_access.unknown_grant_count": 1,
          },
        ],
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  test("unchanged versions perform only the metadata check", async () => {
    const client = new FakeSsmClient();
    const owner = createOwner(client, []);

    await owner.refresh();

    expect(client.versionChecks).toBe(1);
    expect(client.valueReads).toBe(0);
    expect(owner.read()).toEqual({ grants: initialGrants, version: 1 });
  });

  test("a changed version atomically replaces grants on the next tick", async () => {
    const client = new FakeSsmClient();
    const owner = createOwner(client, []);
    client.version = 2;
    client.raw = JSON.stringify(updatedGrants);

    await owner.refresh();

    expect(client.versionChecks).toBe(1);
    expect(client.valueReads).toBe(1);
    expect(owner.read()).toEqual({ grants: updatedGrants, version: 2 });
  });

  test("older metadata and values cannot restore revoked grants", async () => {
    const client = new FakeSsmClient();
    const owner = createOwner(client, []);
    client.version = 11;
    client.raw = JSON.stringify(updatedGrants);
    await owner.refresh();

    client.version = 10;
    client.raw = JSON.stringify(initialGrants);
    await owner.refresh();
    expect(client.valueReads).toBe(1);
    expect(owner.read()).toEqual({ grants: updatedGrants, version: 11 });

    const ownerWithStaleValue = createFeatureAccessGrantsOwner({
      initial: owner.read(),
      onRefreshFailure: () => {},
      source: {
        readVersion: async () => 12,
        readValue: async () => ({
          raw: JSON.stringify(initialGrants),
          version: 10,
        }),
      },
    });
    await ownerWithStaleValue.refresh();
    expect(ownerWithStaleValue.read()).toEqual({
      grants: updatedGrants,
      version: 11,
    });
  });

  test("a late older response cannot replace a newer committed response", async () => {
    const oldResponse = Promise.withResolvers<{
      raw: string;
      version: number;
    }>();
    const oldReadStarted = Promise.withResolvers<undefined>();
    let versionReads = 0;
    let valueReads = 0;
    const owner = createFeatureAccessGrantsOwner({
      initial: { grants: initialGrants, version: 1 },
      onRefreshFailure: () => {},
      source: {
        readVersion: async () => {
          versionReads += 1;
          return versionReads === 1 ? 10 : 11;
        },
        readValue: async () => {
          valueReads += 1;
          if (valueReads === 1) {
            oldReadStarted.resolve(undefined);
            return oldResponse.promise;
          }
          return { raw: JSON.stringify(updatedGrants), version: 11 };
        },
      },
    });

    const oldRefresh = owner.refresh();
    await oldReadStarted.promise;
    await owner.refresh();
    expect(owner.read()).toEqual({ grants: updatedGrants, version: 11 });
    oldResponse.resolve({ raw: JSON.stringify(initialGrants), version: 10 });
    await oldRefresh;
    expect(owner.read()).toEqual({ grants: updatedGrants, version: 11 });
  });

  test("an SSM incident keeps the last good grants and logs once", async () => {
    const client = new FakeSsmClient();
    const failures: unknown[] = [];
    const owner = createOwner(client, failures);
    client.error = new Error("SSM unavailable");

    await owner.refresh();
    await owner.refresh();

    expect(owner.read()).toEqual({ grants: initialGrants, version: 1 });
    expect(failures).toEqual([{ type: "refused", error: client.error }]);
  });

  test("an outage reports its start and that it lasts, and never hides a refusal", async () => {
    const client = new FakeSsmClient();
    const failures: unknown[] = [];
    const owner = createOwner(client, failures);
    const unreachable = new ParameterStoreError({
      message: "Parameter store read timed out",
      reason: "timeout",
    });
    const refusal = new ParameterStoreError({
      message: "Parameter store refused the read",
      reason: "access_denied",
    });
    const refreshes = async (error: Error | null, times: number) => {
      client.error = error;
      for (let tick = 0; tick < times; tick += 1) {
        await owner.refresh();
      }
    };

    await refreshes(unreachable, FEATURE_ACCESS_SUSTAINED_FAILURES - 1);
    expect(failures).toEqual([{ type: "unreachable", error: unreachable }]);
    await refreshes(unreachable, FEATURE_ACCESS_SUSTAINED_FAILURES);
    await refreshes(refusal, 2);
    expect(failures.slice(1)).toEqual([
      { type: "unreachable-sustained", error: unreachable },
      { type: "refused", error: refusal },
    ]);

    await refreshes(null, 1);
    await refreshes(unreachable, 1);
    expect(failures.slice(3)).toEqual([
      { type: "unreachable", error: unreachable },
    ]);
  });

  test("a lasting outage raises an error from the periodic refresh", async () => {
    using _timers = useFakeTimers();
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    const warnings = spyOn(logger, "warn").mockImplementation(() => {});
    const client = new FakeSsmClient();
    client.error = new ParameterStoreError({
      message: "Parameter store read timed out",
      reason: "timeout",
    });
    const stop = await startFeatureAccessGrantsRefresh({
      parameterName: "test-grants",
      source: client.source,
    });
    try {
      while (client.versionChecks < FEATURE_ACCESS_SUSTAINED_FAILURES) {
        expect(errors).not.toHaveBeenCalled();
        const checks = client.versionChecks;
        await jest.advanceTimersByTimeAsync(60_000);
        expect(client.versionChecks).toBe(checks + 1);
      }
      expect(warnings).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls).toEqual([
        [
          "feature_access.refresh_failed",
          expect.objectContaining({
            "failure.grade": "transient",
            "failure.reason": "upstream_unavailable",
            parameterStoreReason: "timeout",
          }),
        ],
      ]);
    } finally {
      await stop?.();
      errors.mockRestore();
      warnings.mockRestore();
      resetFailureObservationsForTesting();
    }
  });

  test("the handler read path makes zero SSM calls", () => {
    const client = new FakeSsmClient();
    const owner = createOwner(client, []);

    const grantsUsedByHandler = owner.read().grants;

    expect(grantsUsedByHandler).toBe(initialGrants);
    expect(client.versionChecks).toBe(0);
    expect(client.valueReads).toBe(0);
  });
});
