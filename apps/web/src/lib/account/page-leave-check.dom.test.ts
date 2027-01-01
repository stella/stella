import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { testPageHost } from "@/lib/account/page-document.test-fixtures";
import { keysOf } from "@/lib/arrays";

GlobalRegistrator.register({ url: "http://localhost:3000/contacts/1" });

const { MutationObserver, onlineManager, QueryClient } =
  await import("@tanstack/react-query");
const { createBrowserHistory } = await import("@tanstack/react-router");
const { registerTypedText } = await import("@/hooks/typed-text");
const { claimPage, memberOfSession, setPageHost } =
  await import("@/lib/account/page-document");
const { keepPageOnceSignedOut } =
  await import("@/lib/account/page-leave-check");
const { pageNotices } = await import("@/lib/account/page-notices");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { expectSession } = await import("@/lib/errors/session-expired");

// The first session read would load these while a test already looks.
await Promise.all([import("@/lib/auth-client"), import("@/lib/errors/auth")]);

const PAGE = "/contacts/1";
const viewOf = (path: string) => `${path}?tab=notes`;
/** As many entries on each side as a row of moves is long. The one before the
 *  page is the same page again. */
const TAB = [
  "/library",
  "/contacts",
  `${PAGE}?tab=files`,
  PAGE,
  "/time",
  "/invoices",
  "/templates",
];
const PAGE_INDEX = TAB.indexOf(PAGE);

type Entry = { href: string; state: unknown };

/** A tab of a browser: Back and Forward arrive after the address has moved. */
const openTab = () => {
  const entries: Entry[] = TAB.map((href, index) => ({
    href,
    state: { __TSR_index: index, key: href },
  }));
  let index = PAGE_INDEX;
  const events = new EventTarget();
  const current = () => entries[index] ?? panic("The tab shows no entry");
  const go = (delta: number) => {
    queueMicrotask(() => {
      if (delta === 0 || entries[index + delta] === undefined) {
        return;
      }
      index += delta;
      events.dispatchEvent(new Event("popstate"));
    });
  };
  const write = (state: unknown, href?: string | null) => {
    entries[index] = { href: href ?? current().href, state };
  };
  return {
    /** Whether the page asks the browser to stay when the tab is closed. */
    asksAtClosing: () =>
      !events.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    shown: () => ({
      href: current().href,
      index,
      entries: entries.map(({ href }) => href),
    }),
    window: {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      document,
      location: {
        get pathname() {
          return current().href.split("?").at(0);
        },
        get search() {
          const [, search] = current().href.split("?");
          return search === undefined ? "" : `?${search}`;
        },
        hash: "",
      },
      history: {
        get state() {
          return current().state;
        },
        get length() {
          return entries.length;
        },
        go,
        back: () => go(-1),
        forward: () => go(1),
        replaceState: (state: unknown, _title: string, href?: string) =>
          write(state, href),
        pushState: (state: unknown, _title: string, href?: string) => {
          entries.length = index + 1;
          index += 1;
          write(state, href ?? panic("A new entry needs an address"));
        },
      },
    },
  };
};

/** What the server says about the sign-in of this browser. */
const ANSWERS = {
  member: () => Response.json(MEMBER_SESSION),
  nobody: () => Response.json(null),
  "no organization": () =>
    Response.json({
      ...MEMBER_SESSION,
      session: { ...MEMBER_SESSION.session, activeOrganizationId: null },
    }),
  broken: () => Response.json({}, { status: 500 }),
  limited: () => Response.json({}, { status: 429 }),
  unreadable: () => new Response("<html>"),
  unreachable: () => panic("The network is gone"),
} as const satisfies Record<string, () => Response>;
type Answer = keyof typeof ANSWERS;

let answer: Answer = "member";
let reads = 0;
/** Holds the answers back until the test lets them go. */
let isAnswered: Promise<unknown> = Promise.resolve();
let isHeld = true;
let now = 0;
let stopHolding: (() => void) | undefined;

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) => {
    const { pathname } = new URL(new Request(input).url);
    if (pathname !== "/api/auth/get-session") {
      return Response.json({});
    }
    reads += 1;
    await isAnswered;
    return ANSWERS[answer]();
  },
  { preconnect: originalFetch.preconnect },
);

const openPage = (check: "checked" | "unchecked" = "checked") => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  setPageHost(testPageHost({ isTypedTextHeld: () => isHeld }));
  claimPage(memberOfSession(MEMBER_SESSION));
  // A new page shows no notice of the one before.
  expectSession(false);
  expectSession(true);
  const tab = openTab();
  const history = createBrowserHistory({ window: tab.window });
  const loads: string[] = [];
  history.subscribe(({ location }) => {
    loads.push(location.href);
  });
  if (check === "checked") {
    keepPageOnceSignedOut(history, queryClient, () => now);
  }
  return { history, loads, queryClient, tab };
};
type OpenPage = ReturnType<typeof openPage>;

/** Lets every step that has its answer finish. */
const settle = async () => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setImmediate(() => resolve(undefined));
  await promise;
};

const MOVES = {
  click: ({ history }) => history.push("/workspaces"),
  /** The page's own view, such as a filter. */
  view: ({ history }) => history.replace(viewOf(history.location.pathname)),
  /** The same, as an entry of its own. */
  newView: ({ history }) => history.push(viewOf(history.location.pathname)),
  back: ({ history }) => history.back(),
  forward: ({ history }) => history.forward(),
} as const satisfies Record<string, (page: OpenPage) => void>;

beforeEach(() => {
  answer = "member";
  reads = 0;
  isAnswered = Promise.resolve();
  isHeld = true;
  now = 0;
  stopHolding = registerTypedText(() => isHeld);
});
afterEach(() => {
  stopHolding?.();
  expectSession(false);
  setPageHost(null);
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const isTold = () => pageNotices.getState().expired !== null;

type Move = keyof typeof MOVES;

/** Every row of one to three moves. */
const ROWS = keysOf(MOVES).flatMap((first) => [
  [first],
  ...keysOf(MOVES).flatMap((second) => [
    [first, second],
    ...keysOf(MOVES).map((third) => [first, second, third]),
  ]),
]);

/** The row that leads to the same place without the check. A chosen page
 *  waits for its answer: it opens last, and only where neither another one
 *  nor Back or Forward came after it. */
const rowWithoutCheck = (row: Move[], said: Answer): Move[] => {
  const isLetGo = said !== "nobody" && said !== "no organization";
  const last = row.findLast(
    (move, index) =>
      move === "click" ||
      move === "back" ||
      // Behind a new entry there is nothing to go forward to.
      (move === "forward" && !row.slice(0, index).includes("newView")),
  );
  const others = row.filter((move) => move !== "click");
  return last === "click" && isLetGo ? [...others, "click"] : others;
};

const pathOf = (href: string) => href.split("?").at(0);

/** What a row of moves, each made before the answer, leaves behind. */
const outcomeOf = async (page: OpenPage, row: Move[]) => {
  const answered = Promise.withResolvers<undefined>();
  isAnswered = answered.promise;
  for (const move of row) {
    MOVES[move](page);
    await settle();
  }
  answered.resolve(undefined);
  await settle();
  await settle();
  const shown = page.tab.shown();
  return {
    shown,
    loads: [...page.loads],
    isRouterThere: page.history.location.href === shown.href,
    isCountRight: page.history.location.state.__TSR_index === shown.index,
    isPageThere: pathOf(page.loads.at(-1) ?? PAGE) === pathOf(shown.href),
  };
};

/** A known exception: the router counts a chosen page when it is chosen, so
 *  each entry the page writes for its own view meanwhile is missing. */
const isCountedTooEarly = (row: Move[], wanted: Move[]) =>
  wanted.at(-1) === "click" &&
  row.slice(row.lastIndexOf("click")).includes("newView");

test.each(keysOf(ANSWERS))(
  "every row of moves ends as without the check, but for a chosen page that waits for its answer: %s",
  async (said) => {
    const wrong: unknown[] = [];
    const check = (label: string, found: unknown, wanted: unknown) => {
      if (!Bun.deepEquals(found, wanted)) {
        wrong.push({ label, found, wanted });
      }
    };
    answer = said;

    const run = async (row: Move[], holds: boolean) => {
      const label = `${row.join(", ")}, ${holds ? "held" : "nothing held"}`;
      isHeld = holds;
      const wantedRow = holds ? rowWithoutCheck(row, said) : row;
      const other = openPage("unchecked");
      const wanted = await outcomeOf(other, wantedRow);
      const wantedNext = await outcomeOf(other, ["back"]);

      reads = 0;
      const page = openPage();
      const isCountRight = !holds || !isCountedTooEarly(row, wantedRow);
      check(label, await outcomeOf(page, row), { ...wanted, isCountRight });
      const isAsked = holds && row.includes("click");
      check(label, reads, isAsked ? 1 : 0);
      // Without an organization the page has a notice of its own.
      check(label, isTold(), isAsked && said === "nobody");
      check(`${label}, Back`, await outcomeOf(page, ["back"]), wantedNext);
    };

    for (const row of ROWS) {
      await run(row, true);
      await run(row, false);
    }
    expect(wrong).toEqual([]);
  },
);

test("a page that only has a change waiting to be sent stays for nobody, and goes without an organization", async () => {
  isHeld = false;
  const endsAt = async (said: Answer) => {
    answer = said;
    const { history, queryClient } = openPage();
    const change = new MutationObserver(queryClient, {
      mutationFn: async () => await Promise.resolve(),
    });
    onlineManager.setOnline(false);
    const sent = change.mutate();
    await settle();
    expect(change.getCurrentResult().isPaused).toBe(true);
    history.push("/workspaces");
    await settle();
    await settle();
    onlineManager.setOnline(true);
    await queryClient.resumePausedMutations();
    await sent;
    return history.location.href;
  };
  expect(await endsAt("nobody")).toBe(PAGE);
  expect(await endsAt("no organization")).toBe("/workspaces");
  expect(reads).toBe(2);
});

test("the same member counts for half a minute, and nobody is never remembered", async () => {
  const page = openPage();
  const moveTo = async (href: string) => {
    page.history.push(href);
    await settle();
  };
  await moveTo("/workspaces");
  now = 29_999;
  await moveTo("/contacts");
  expect(reads).toBe(1);

  now = 30_000;
  answer = "nobody";
  await moveTo("/workspaces");
  await moveTo("/workspaces");
  expect(reads).toBe(3);
  expect(page.history.location.href).toBe("/contacts");

  answer = "member";
  await moveTo("/workspaces");
  expect(page.history.location.href).toBe("/workspaces");
});

test("another view of the same page and the sign-in page are never asked about", async () => {
  answer = "nobody";
  const page = openPage();
  for (const href of [viewOf(PAGE), "/auth"]) {
    page.history.push(href);
    await settle();
    expect(page.history.location.href).toBe(href);
  }
  expect(reads).toBe(0);
});

test("closing the tab asks nothing because of this check", () => {
  const { history, tab } = openPage();
  expect(tab.asksAtClosing()).toBe(false);
  history.block({ blockerFn: () => true });
  expect(tab.asksAtClosing()).toBe(true);
});
