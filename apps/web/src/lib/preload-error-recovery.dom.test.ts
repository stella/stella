import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { browserStorage } from "@/lib/account/browser-storage";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

beforeAll(() => {
  Object.defineProperty(globalThis, "__APP_COMMIT_SHA__", {
    configurable: true,
    value: "running-build",
  });
});

const {
  classifyFailedChunkLoad,
  holdReloadWhileSaving,
  installPreloadErrorRecovery,
  isWorkOpen,
  recoverFromStaleDeploymentLoad,
  resumeHeldUpdateOnNavigation,
  shouldHoldReload,
} = await import("./preload-error-recovery");
const { createElement } = await import("react");
const { act, cleanup, render } = await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");

const { registerTypedText } = await import("@/hooks/typed-text");
const { registerUnsavedWork } = await import("@/hooks/unsaved-work-registry");

const CHUNK_ERROR = new TypeError(
  "Failed to fetch dynamically imported module: https://example.test/chunk.js",
);

const setOnline = (online: boolean) => {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: online,
  });
};

/** What the browser sends for a person; a script's own events are not trusted. */
const personEvent = (type: string) =>
  Object.defineProperty(new Event(type, { bubbles: true }), "isTrusted", {
    value: true,
  });

afterEach(() => {
  cleanup();
  holdReloadWhileSaving(() => false);
  window.history.replaceState(null, "", "/");
  browserStorage("session")?.clear();
  setOnline(true);
  mock.restore();
});

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "__APP_COMMIT_SHA__");
  await unregisterDomEnvironment();
});

describe("failed chunk recovery", () => {
  test("offline failure does not reload or swallow the preload rejection", async () => {
    setOnline(false);
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );
    installPreloadErrorRecovery();
    const event = Object.assign(
      new Event("vite:preloadError", { cancelable: true }),
      { payload: CHUNK_ERROR },
    );

    window.dispatchEvent(event);
    await Promise.resolve();

    expect(event.defaultPrevented).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(await recoverFromStaleDeploymentLoad(CHUNK_ERROR)).toEqual({
      type: "not-skew",
    });
  });

  test("same-build failure does not reload", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ commit: "running-build" })),
    );
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );

    expect(await recoverFromStaleDeploymentLoad(CHUNK_ERROR)).toEqual({
      type: "not-skew",
    });
    expect(reload).not.toHaveBeenCalled();
  });

  test("confirmed build skew reloads once", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ commit: "new-build" })),
    );
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );

    expect(await recoverFromStaleDeploymentLoad(CHUNK_ERROR)).toEqual({
      type: "build-skew",
    });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["unsaved work", () => registerUnsavedWork()],
    ["typed text", () => registerTypedText(() => true)],
  ])("confirmed build skew leaves a page with %s alone", async (_, hold) => {
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => await Promise.resolve(Response.json({ commit: "new" })),
        { preconnect: () => undefined },
      ),
    );
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );
    const release = hold();

    expect(await recoverFromStaleDeploymentLoad(CHUNK_ERROR)).toEqual({
      type: "not-skew",
    });
    expect(reload).not.toHaveBeenCalled();

    release();
    expect(await recoverFromStaleDeploymentLoad(CHUNK_ERROR)).toEqual({
      type: "build-skew",
    });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("a page nobody changed reloads, whatever the app fills in by itself", () => {
    installPreloadErrorRecovery();
    window.history.replaceState(null, "", "/filled-in");
    document.body.dispatchEvent(new Event("input", { bubbles: true }));
    expect(shouldHoldReload()).toBe(false);
  });

  // Before any case that types: the page remembers the last change for good.
  test("a save on its way holds the reload although nobody typed", () => {
    let saving = true;
    const release = holdReloadWhileSaving(() => saving);
    expect(shouldHoldReload()).toBe(true);
    saving = false;
    expect(shouldHoldReload()).toBe(false);
    release();
  });

  test("a panel that stays beside the next page holds the reload while the cursor is in it", () => {
    installPreloadErrorRecovery();
    window.history.replaceState(null, "", "/beside-a-panel");
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    field.dispatchEvent(personEvent("input"));
    window.history.replaceState(null, "", "/next-page");
    expect(shouldHoldReload()).toBe(true);
    field.blur();
    expect(shouldHoldReload()).toBe(false);
    field.remove();
  });

  test("something pasted inside an editor of a panel holds the reload while the cursor is in that editor", () => {
    installPreloadErrorRecovery();
    window.history.replaceState(null, "", "/beside-an-editor");
    const editor = document.createElement("div");
    editor.tabIndex = 0;
    const paragraph = document.createElement("p");
    editor.append(paragraph);
    document.body.append(editor);
    editor.focus();
    paragraph.dispatchEvent(personEvent("paste"));
    window.history.replaceState(null, "", "/next-page");
    expect(shouldHoldReload()).toBe(true);
    editor.remove();
    expect(shouldHoldReload()).toBe(false);
  });

  test("something pasted into no field holds the reload on that page only", () => {
    installPreloadErrorRecovery();
    window.history.replaceState(null, "", "/no-field");
    document.body.dispatchEvent(personEvent("paste"));
    expect(shouldHoldReload()).toBe(true);
    window.history.replaceState(null, "", "/next-page");
    expect(shouldHoldReload()).toBe(false);
  });

  test.each(["input", "paste", "drop"])(
    "a page somebody changed by %s reloads only once they went on and the save is answered",
    async (type) => {
      spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
          async () => await Promise.resolve(Response.json({ commit: "new" })),
          { preconnect: () => undefined },
        ),
      );
      const reload = spyOn(window.location, "reload").mockImplementation(
        () => undefined,
      );
      let saving = false;
      const release = holdReloadWhileSaving(() => saving);
      installPreloadErrorRecovery();
      window.history.replaceState(null, "", `/typed-by-${type}`);
      const field = document.createElement("input");
      document.body.append(field);

      expect(shouldHoldReload()).toBe(false);
      field.dispatchEvent(personEvent(type));
      // A form can hold the text of a field that is no longer on the page.
      field.remove();
      expect(shouldHoldReload()).toBe(true);
      expect(await recoverFromStaleDeploymentLoad(CHUNK_ERROR)).toEqual({
        type: "not-skew",
      });

      saving = true;
      window.history.replaceState(null, "", "/next-page");
      expect(shouldHoldReload()).toBe(true);
      expect(reload).not.toHaveBeenCalled();

      saving = false;
      expect(await recoverFromStaleDeploymentLoad(CHUNK_ERROR)).toEqual({
        type: "build-skew",
      });
      expect(reload).toHaveBeenCalledTimes(1);
      release();
    },
  );

  test("an update held for open work is taken up once, at the first page change without it", async () => {
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => await Promise.resolve(Response.json({ commit: "new" })),
        { preconnect: () => undefined },
      ),
    );
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );
    const root = createRootRoute();
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ["/first"] }),
      isServer: false,
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "$" }),
      ]),
    });
    render(createElement(RouterProvider, { router }));
    const open = async (href: string) => {
      const resolved = Promise.withResolvers<undefined>();
      const stop = router.subscribe("onResolved", () => {
        resolved.resolve(undefined);
      });
      await act(async () => {
        await router.navigate({ href });
        await resolved.promise;
      });
      stop();
    };
    await open("/start");
    const stop = resumeHeldUpdateOnNavigation(router);
    await open("/nothing-held");
    expect(reload).not.toHaveBeenCalled();

    const release = registerUnsavedWork();
    await recoverFromStaleDeploymentLoad(CHUNK_ERROR);
    await open("/still-unsaved");
    expect(reload).not.toHaveBeenCalled();

    release();
    await open("/still-unsaved?tab=notes");
    expect(reload).not.toHaveBeenCalled();
    await open("/saved");
    expect(reload).toHaveBeenCalledTimes(1);
    await open("/later");
    expect(reload).toHaveBeenCalledTimes(1);
    stop();
  });

  test("an update held for open work is taken up when the tab is hidden, not when it is shown", async () => {
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => await Promise.resolve(Response.json({ commit: "new" })),
        { preconnect: () => undefined },
      ),
    );
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );
    const visibility = spyOn(document, "visibilityState", "get");
    installPreloadErrorRecovery();
    const release = registerUnsavedWork();
    await recoverFromStaleDeploymentLoad(CHUNK_ERROR);
    release();

    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(reload).not.toHaveBeenCalled();
    visibility.mockReturnValue("hidden");
    // Without a connection a reload would leave the browser's own error page.
    setOnline(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(reload).not.toHaveBeenCalled();
    // Nobody is told to save work that is not there.
    expect(isWorkOpen()).toBe(false);
    setOnline(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("somebody who asks again gets on after a change, but not over open work", async () => {
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => await Promise.resolve(Response.json({ commit: "new" })),
        { preconnect: () => undefined },
      ),
    );
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );
    installPreloadErrorRecovery();
    window.history.replaceState(null, "", "/asked-again");
    document.body.dispatchEvent(personEvent("input"));
    const release = registerUnsavedWork();
    expect(await recoverFromStaleDeploymentLoad(CHUNK_ERROR, "person")).toEqual(
      { type: "not-skew" },
    );

    release();
    expect(await recoverFromStaleDeploymentLoad(CHUNK_ERROR)).toEqual({
      type: "not-skew",
    });
    expect(reload).not.toHaveBeenCalled();
    expect(await recoverFromStaleDeploymentLoad(CHUNK_ERROR, "person")).toEqual(
      { type: "build-skew" },
    );
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("confirmed skew with the reload guard set becomes not-skew", async () => {
    spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ commit: "new-build" })),
    );
    browserStorage("session")?.setItem(
      "stella:preload-reload-at",
      String(Date.now()),
    );
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );

    expect(await recoverFromStaleDeploymentLoad(CHUNK_ERROR)).toEqual({
      type: "not-skew",
    });
    expect(reload).not.toHaveBeenCalled();
  });

  test("probe failure is not build skew", async () => {
    spyOn(globalThis, "fetch").mockRejectedValue(
      new TypeError("Failed to fetch"),
    );
    expect(await classifyFailedChunkLoad()).toEqual({ type: "not-skew" });
  });

  test("an oversized manifest is cancelled without waiting for the body to close", async () => {
    let cancelled = false;
    spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(1025));
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
    );

    expect(await classifyFailedChunkLoad()).toEqual({ type: "not-skew" });
    await Promise.resolve();
    expect(cancelled).toBe(true);
  });

  test("the Vite listener leaves unrelated import failures for the route boundary", () => {
    installPreloadErrorRecovery();
    const event = Object.assign(
      new Event("vite:preloadError", { cancelable: true }),
      { payload: new Error("route module evaluation failed") },
    );
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});
