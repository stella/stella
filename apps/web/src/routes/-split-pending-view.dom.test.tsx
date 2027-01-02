import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { RouteComponent } from "@tanstack/react-router";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  drainReactScheduler,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const testing = await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { LeafPendingView } = await import("@/routes/-route-pending-view");

afterEach(() => {
  testing.cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const PagePending = () => <p data-testid="page-pending" />;

/** A build loads each page's loading view from a chunk of its own. */
const splitView = (View: RouteComponent = PagePending) => {
  const chunk = Promise.withResolvers<{ default: RouteComponent }>();
  return {
    view: router.lazyRouteComponent(async () => await chunk.promise),
    arrive: () => {
      chunk.resolve({ default: View });
    },
    fail: () => {
      chunk.reject(new TypeError("The chunk did not load"));
    },
  };
};

type HeldBy = "page" | "layout" | "root";

/**
 * A layout that frames its pages, and a step from one to another. `heldBy`
 * names whose check the step waits for; the loading view's chunk is asked for
 * only then, so it arrives after the time at which the view is due.
 */
const openFrame = async (heldBy: HeldBy, startAt = "/") => {
  const split = splitView();
  const slow = splitView(() => <p data-testid="slow-pending" />);
  const check = Promise.withResolvers<undefined>();
  const shown: string[] = [];
  let isStepping = false;
  const waitFor = (owner: HeldBy) => async () => {
    if (isStepping && owner === heldBy) {
      await check.promise;
    }
  };
  const rootRoute = router.createRootRoute({
    beforeLoad: waitFor("root"),
    // On a first load the root would stand in for the page until it is ready.
    pendingMs: Number.POSITIVE_INFINITY,
  });
  const frameRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    id: "frame",
    beforeLoad: waitFor("layout"),
    component: () => (
      <div data-testid="frame">
        <textarea aria-label="Draft" dir="ltr" />
        <router.Outlet />
      </div>
    ),
    pendingComponent: LeafPendingView,
  });
  const firstRoute = router.createRoute({
    getParentRoute: () => frameRoute,
    path: "/",
    component: () => <p data-testid="first" />,
  });
  const loaded = Promise.withResolvers<undefined>();
  const nextRoute = router.createRoute({
    getParentRoute: () => frameRoute,
    path: "/next",
    beforeLoad: waitFor("page"),
    loader: async () => await loaded.promise,
    component: () => <p data-testid="next" />,
    pendingComponent: split.view,
  });
  const slowRoute = router.createRoute({
    getParentRoute: () => frameRoute,
    path: "/slow",
    component: () => <p data-testid="slow" />,
    pendingComponent: slow.view,
  });
  const otherRoute = router.createRoute({
    getParentRoute: () => frameRoute,
    path: "/other",
    component: () => <p data-testid="other" />,
  });
  // Outside the frame, as the sign-in page is.
  const signInRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    path: "/sign-in",
    component: () => <p data-testid="sign-in" />,
  });
  const app = router.createRouter({
    routeTree: rootRoute.addChildren([
      frameRoute.addChildren([firstRoute, nextRoute, slowRoute, otherRoute]),
      signInRoute,
    ]),
    history: router.createMemoryHistory({ initialEntries: [startAt] }),
    defaultPendingComponent: () => <p data-testid="default-pending" />,
    defaultPendingMs: 0,
    defaultPendingMinMs: 0,
  });
  const view = testing.render(<router.RouterProvider router={app} />);
  if (startAt === "/") {
    await view.findByTestId("first");
  }
  const record = new MutationObserver(() => {
    for (const id of ["page-pending", "next", "default-pending"]) {
      if (view.queryByTestId(id) !== null) {
        shown.push(id);
      }
    }
  });
  record.observe(view.container, { childList: true, subtree: true });
  return {
    ...split,
    arriveSlow: slow.arrive,
    app,
    /** What the step put on screen at any moment. */
    shown,
    view,
    load: () => {
      loaded.resolve(undefined);
    },
    passCheck: () => {
      check.resolve(undefined);
    },
    refuseCheck: () => {
      check.reject(router.redirect({ href: "/sign-in" }));
    },
    step: async () => {
      isStepping = true;
      await app.navigate({ href: "/next" });
    },
  };
};

/** The loading view is due at once: everything the step can draw by now. */
const drawn = async () => {
  await testing.act(async () => {
    await drainReactScheduler();
  });
};

/** React hides what a suspended part above it replaces. */
const isShown = (element: HTMLElement) => {
  for (
    let node: HTMLElement | null = element;
    node !== null;
    node = node.parentElement
  ) {
    if (node.style.display === "none") {
      return false;
    }
  }
  return true;
};

const expectFrameKept = (
  view: Awaited<ReturnType<typeof openFrame>>["view"],
) => {
  const frame = view.getByTestId("frame");
  const draft = view.getByLabelText("Draft");
  expect({
    frame: isShown(frame),
    focused: document.activeElement === draft,
    standIn: view.queryByTestId("default-pending"),
    text: draft instanceof HTMLTextAreaElement ? draft.value : null,
  }).toEqual({
    frame: true,
    focused: true,
    standIn: null,
    text: "Unsent words",
  });
};

const expectFrameThroughStep = async (heldBy: HeldBy) => {
  const { arrive, load, passCheck, step, view } = await openFrame(heldBy);
  const draft = view.getByLabelText("Draft");
  testing.fireEvent.change(draft, { target: { value: "Unsent words" } });
  draft.focus();
  const arrival = step();

  await drawn();
  expectFrameKept(view);
  passCheck();
  await drawn();
  expectFrameKept(view);
  expect(view.queryByTestId("first")).not.toBeNull();

  arrive();
  await view.findByTestId("page-pending");
  expectFrameKept(view);

  load();
  await testing.act(async () => {
    await arrival;
  });
  await view.findByTestId("next");
  expectFrameKept(view);
};

test("the frame stays while the root's check holds a page's loading view", async () => {
  await expectFrameThroughStep("root");
});

test("the frame stays while the layout's check holds a page's loading view", async () => {
  await expectFrameThroughStep("layout");
});

test("the frame stays while the page's check holds a page's loading view", async () => {
  await expectFrameThroughStep("page");
});

test("the open page stays when a loading view cannot be loaded", async () => {
  const { fail, load, passCheck, step, view } = await openFrame("page");
  const draft = view.getByLabelText("Draft");
  testing.fireEvent.change(draft, { target: { value: "Unsent words" } });
  draft.focus();
  const arrival = step();
  passCheck();
  fail();
  await drawn();
  expectFrameKept(view);
  expect(view.queryByTestId("first")).not.toBeNull();

  load();
  await testing.act(async () => {
    await arrival;
  });
  await view.findByTestId("next");
  expectFrameKept(view);
});

test("the last step wins while a loading view is on its way", async () => {
  const { app, arrive, load, passCheck, shown, step, view } =
    await openFrame("page");
  const first = step();
  passCheck();
  await drawn();
  await testing.act(async () => {
    await app.navigate({ href: "/other" });
  });
  await view.findByTestId("other");

  arrive();
  load();
  await drawn();
  await testing.act(async () => {
    await first;
  });
  expect(view.queryByTestId("other")).not.toBeNull();
  expect(app.state.location.pathname).toBe("/other");
  expect(shown).toEqual([]);
});

test("going back while a loading view is on its way stays back", async () => {
  const { app, arrive, load, passCheck, shown, step, view } =
    await openFrame("page");
  const first = step();
  passCheck();
  await drawn();
  app.history.back();
  await drawn();

  arrive();
  await drawn();
  await testing.act(async () => {
    await first;
  });
  expect(view.queryByTestId("first")).not.toBeNull();
  expect(app.state.location.pathname).toBe("/");
  expect(shown).toEqual([]);

  app.history.forward();
  await view.findByTestId("page-pending");
  load();
  await view.findByTestId("next");
  expect(shown).not.toContain("default-pending");
});

test("a load that takes the step over shows the view it waited for", async () => {
  const { app, arrive, load, passCheck, step, view } = await openFrame("page");
  const first = step();
  passCheck();
  await drawn();
  const again = app.invalidate();
  await drawn();
  expect(isShown(view.getByTestId("first"))).toBe(true);

  arrive();
  await view.findByTestId("page-pending");
  load();
  await testing.act(async () => {
    await Promise.all([first, again]);
  });
  await view.findByTestId("next");
});

test("a second step replaces a loading view that is on screen", async () => {
  const { app, arrive, arriveSlow, passCheck, step, view } = await openFrame(
    "layout",
    "/sign-in",
  );
  await view.findByTestId("sign-in");
  const first = step();
  arrive();
  await view.findByTestId("page-pending");

  const second = app.navigate({ href: "/slow" });
  await drawn();
  expect(isShown(view.getByTestId("page-pending"))).toBe(true);
  expect(view.queryByTestId("default-pending")).toBeNull();

  arriveSlow();
  await view.findByTestId("slow-pending");
  expect(view.queryByTestId("page-pending")).toBeNull();

  passCheck();
  await testing.act(async () => {
    await Promise.all([first, second]);
  });
  await view.findByTestId("slow");
});

test("a refused step leaves the page although its loading view never comes", async () => {
  const { refuseCheck, shown, step, view } = await openFrame("page");
  const arrival = step();
  await drawn();
  refuseCheck();
  await testing.act(async () => {
    await arrival;
  });
  await view.findByTestId("sign-in");
  expect(view.queryByTestId("first")).toBeNull();
  expect(view.queryByTestId("frame")).toBeNull();
  expect(shown).toEqual([]);
});

test("a first page shows the stand-in until its loading view is there", async () => {
  const { arrive, load, view } = await openFrame("page", "/next");
  await view.findByTestId("default-pending");
  arrive();
  await view.findByTestId("page-pending");
  load();
  await view.findByTestId("next");
});
