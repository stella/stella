import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { browserStorage } from "@/lib/account/browser-storage";
import { APIError } from "@/lib/errors/api";
import { AuthClientError } from "@/lib/errors/auth";
import { installPreloadErrorRecovery } from "@/lib/preload-error-recovery";
import { CriticalQueryTimeoutError } from "@/lib/react-query";

import {
  isNetworkError,
  recoverRouteError,
  resolveRouteErrorRecovery,
  resolveRouteErrorSupport,
} from "./route-components.logic";
import type { RouteErrorSupport } from "./route-components.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.defineProperty(globalThis, "__APP_COMMIT_SHA__", {
  configurable: true,
  value: "running-build",
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "__APP_COMMIT_SHA__");
  await unregisterDomEnvironment();
});

afterEach(() => {
  window.history.replaceState(null, "", "/");
  browserStorage("session")?.clear();
  mock.restore();
});

type SupportOptions = Parameters<typeof resolveRouteErrorSupport>[0];

describe("route error recovery", () => {
  test("keeps every unconfirmed dynamic-import failure on the retry path", () => {
    const messages = [
      "Failed to fetch dynamically imported module: https://example.test/chunk.js",
      "error loading dynamically imported module: https://example.test/chunk.js",
      "Importing a module script failed.",
      "Unable to preload CSS for /assets/chunk.css",
      'Failed to load module script: Expected a JavaScript module script but the server responded with a MIME type of "text/html".',
    ];

    for (const message of messages) {
      expect(resolveRouteErrorRecovery(new TypeError(message))).toEqual({
        type: "retry-route",
      });
    }
  });

  test("a same-build rejected import retries without reloading", async () => {
    const actions: string[] = [];
    spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ commit: "running-build" })),
    );

    const recovery = recoverRouteError({
      error: new TypeError(
        "Failed to fetch dynamically imported module: https://example.test/chunk.js",
      ),
      recordRetryStarted: async () => {
        actions.push("record");
      },
      reloadPage: () => {
        actions.push("reload");
      },
      retryRoute: () => {
        actions.push("retry");
      },
    });

    await recovery;
    expect(actions).toEqual(["record", "retry"]);
  });

  test("trying again on an outdated page loads the new build, also after a change", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ commit: "newer-build" }),
    );
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );
    const actions: string[] = [];
    installPreloadErrorRecovery();
    window.history.replaceState(null, "", "/changed-page");
    window.dispatchEvent(
      Object.defineProperty(new Event("input"), "isTrusted", { value: true }),
    );

    await recoverRouteError({
      error: new TypeError(
        "Failed to fetch dynamically imported module: https://example.test/chunk.js",
      ),
      recordRetryStarted: async (recovery) => {
        actions.push(recovery);
      },
      reloadPage: () => {
        actions.push("reload");
      },
      retryRoute: () => {
        actions.push("retry");
      },
    });

    expect(actions).toEqual(["reload-page"]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("keeps ordinary route errors on the in-app retry path", async () => {
    const actions: string[] = [];

    await recoverRouteError({
      error: new TypeError("Cannot read properties of null"),
      recordRetryStarted: async () => {
        actions.push("record");
      },
      reloadPage: () => {
        actions.push("reload");
      },
      retryRoute: () => {
        actions.push("retry");
      },
    });

    expect(actions).toEqual(["record", "retry"]);
  });
});

describe("route network error classification", () => {
  test("recognises query timeouts and browser network errors", () => {
    expect(
      isNetworkError(
        new CriticalQueryTimeoutError({
          message: "Critical query timed out",
          queryKey: ["files", "field_1"],
          timeoutMs: 10_000,
        }),
      ),
    ).toBe(true);
    expect(isNetworkError(new TypeError("Failed to fetch"))).toBe(true);
    expect(
      isNetworkError(
        new TypeError("NetworkError when attempting to fetch resource."),
      ),
    ).toBe(true);
    expect(isNetworkError(new TypeError("Load failed"))).toBe(true);
  });

  test("treats status 0 API and auth errors as transient network failures", () => {
    expect(
      isNetworkError(
        new APIError({
          status: 0,
          transportKind: "network",
          message: "The connection was lost",
        }),
      ),
    ).toBe(true);
    expect(
      isNetworkError(
        new AuthClientError({
          message: "Unknown error",
          status: 0,
          statusText: "",
        }),
      ),
    ).toBe(true);
  });

  test("does not classify ordinary API or type errors as network failures", () => {
    expect(
      isNetworkError(new APIError({ status: 500, message: "Server error" })),
    ).toBe(false);
    expect(
      isNetworkError(new TypeError("Cannot read properties of null")),
    ).toBe(false);
  });
});

describe("route error support", () => {
  test.each([
    ["hosted", "authenticated", { type: "report" }],
    ["selfHosted", "authenticated", { type: "report" }],
    ["selfHosted", "anonymous", { type: "administrator" }],
    ["selfHosted", "checking", { type: "administrator" }],
    ["selfHosted", "unavailable", { type: "administrator" }],
    ["hosted", "anonymous", { type: "none" }],
    ["hosted", "checking", { type: "none" }],
    ["hosted", "unavailable", { type: "none" }],
  ] as const satisfies readonly (readonly [
    SupportOptions["deployment"],
    SupportOptions["session"],
    RouteErrorSupport,
  ])[])(
    "offers %s deployments with a %s session the matching destination",
    (deployment, session, expected) => {
      expect(resolveRouteErrorSupport({ deployment, session })).toEqual(
        expected,
      );
    },
  );
});
