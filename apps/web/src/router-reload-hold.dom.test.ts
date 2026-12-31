import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { plugin } from "bun";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

const ORIGIN = "http://localhost:3000";

GlobalRegistrator.register({ url: `${ORIGIN}/` });
plugin({
  name: "vite-worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});

const { getRouter } = await import("./router");
const { browserStorage } = await import("@/lib/account/browser-storage");
const { duringPageWork } = await import("@/lib/account/page-work");
const { sessionFetch } = await import("@/lib/account/session-fetch");
const {
  holdReloadWhileSaving,
  installPreloadErrorRecovery,
  recoverFromStaleDeploymentLoad,
} = await import("@/lib/preload-error-recovery");

const CHUNK_ERROR = new TypeError(
  "Failed to fetch dynamically imported module: https://example.test/chunk.js",
);
const VERSION_PATH = "/version.json";
const TIMEOUT = { type: "total", ms: 60_000 } as const;

beforeAll(() => {
  Object.defineProperty(globalThis, "__APP_COMMIT_SHA__", {
    configurable: true,
    value: "running-build",
  });
  installPreloadErrorRecovery();
});

beforeEach(() => {
  browserStorage("session")?.clear();
  // Only the application's own wiring says what counts as saving.
  getRouter().options.context.queryClient.clear();
});

afterEach(() => {
  holdReloadWhileSaving(() => false);
  mock.restore();
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "__APP_COMMIT_SHA__");
  await unregisterDomEnvironment();
});

/** A newer build is out; every other request waits for `answer`. */
const startPage = () => {
  const answer = Promise.withResolvers<Response>();
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request) =>
        String(input instanceof Request ? input.url : input).includes(
          VERSION_PATH,
        )
          ? Response.json({ commit: "new" })
          : await answer.promise,
      { preconnect: () => undefined },
    ),
  );
  const reload = spyOn(window.location, "reload").mockImplementation(
    () => undefined,
  );
  const visibility = spyOn(document, "visibilityState", "get");
  visibility.mockReturnValue("hidden");
  return {
    answer,
    reload,
    hideTab: () => document.dispatchEvent(new Event("visibilitychange")),
  };
};

test("a direct write holds the reload of a hidden tab until its answer begins", async () => {
  const { answer, reload, hideTab } = startPage();
  const saving = sessionFetch(`${ORIGIN}/save`, {
    method: "POST",
    timeout: TIMEOUT,
  });
  await recoverFromStaleDeploymentLoad(CHUNK_ERROR);
  hideTab();
  expect(reload).not.toHaveBeenCalled();

  // The headers are here; the body never ends.
  answer.resolve(new Response(new ReadableStream()));
  await saving;
  hideTab();
  expect(reload).toHaveBeenCalledTimes(1);
});

test.each([
  {
    kind: "read",
    start: async () =>
      await sessionFetch(`${ORIGIN}/read`, { timeout: TIMEOUT }),
  },
  {
    kind: "download",
    start: async () =>
      await duringPageWork(
        "download",
        async () => await sessionFetch(`${ORIGIN}/file`, { timeout: TIMEOUT }),
      ),
  },
])("a $kind under way does not hold the reload", async ({ start }) => {
  const { answer, reload } = startPage();
  const reading = start();
  await recoverFromStaleDeploymentLoad(CHUNK_ERROR);
  expect(reload).toHaveBeenCalledTimes(1);
  answer.resolve(new Response(null));
  await reading;
});
