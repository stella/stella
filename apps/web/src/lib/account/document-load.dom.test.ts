import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

const ORIGIN = "http://localhost:3000";
const SHOWN = `${ORIGIN}/chat/example?tab=notes`;

GlobalRegistrator.register({ url: SHOWN });

const { setLeavePhase } = await import("@/hooks/open-work");
const { holdUnsavedWork } = await import("@/hooks/use-unsaved-work");
const { openDocument, startDocument } =
  await import("@/lib/account/document-load");
const { endSessionPage } = await import("@/lib/account/session-document");

let loads: string[] = [];
let releaseWork: (() => void) | undefined;

/** What the browser does first: it asks the page whether it may go. */
const askPage = () => {
  window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
};

beforeEach(() => {
  loads = [];
  window.history.replaceState(null, "", SHOWN);
  spyOn(window.location, "replace").mockImplementation((href) => {
    loads.push(`replace ${new URL(href, SHOWN).href}`);
    askPage();
  });
  spyOn(window.location, "reload").mockImplementation(() => {
    loads.push(`reload ${window.location.href}`);
    askPage();
  });
});
afterEach(() => {
  mock.restore();
  releaseWork?.();
  releaseWork = undefined;
  setLeavePhase("idle");
  document.documentElement.hidden = false;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Time in which a page whose question is closed goes on. */
const CLOSED_MS = 50;

/** Whether the page goes on once the browser's question is closed. */
const settles = async (opened: Promise<void>) => {
  let state = "waits";
  void opened.then(() => {
    state = "stays";
    return state;
  });
  // real-time: nothing signals that a page goes on waiting.
  // oxlint-disable-next-line no-real-timers-in-tests/no-real-timers-in-tests -- nothing signals that a page goes on waiting
  await Bun.sleep(CLOSED_MS);
  return state;
};

test.each([
  ["another page", "/workspaces", `replace ${ORIGIN}/workspaces`],
  [
    "a passage of another page",
    "/workspaces#section=2",
    `replace ${ORIGIN}/workspaces#section=2`,
  ],
  [
    "a passage of the page with another query",
    "/chat/example#section=2",
    `replace ${ORIGIN}/chat/example#section=2`,
  ],
  [
    "a passage of the page on screen",
    "/chat/example?tab=notes#section=2",
    `reload ${SHOWN}#section=2`,
  ],
  ["the page on screen", "/chat/example?tab=notes", `reload ${SHOWN}`],
])("%s loads as a new document", (_name, href, load) => {
  startDocument(href, { onStay: () => undefined });
  expect(loads).toEqual([load]);
});

test.each([
  "https://other.example/page",
  "//other.example/page",
  "/\\other.example/page",
  "/chat/..//other.example/page",
  "mailto:reader@other.example",
  "data:text/html,page",
  "",
])("an address that is no path of this site leads home: %p", (href) => {
  startDocument(href, { onStay: () => undefined });
  expect(loads).toEqual([`replace ${ORIGIN}/`]);
});

test.each(["/workspaces#section=2", "/chat/example?tab=notes#section=2"])(
  "whoever stays with unsaved work keeps the page and its address: %s",
  async (href) => {
    releaseWork = holdUnsavedWork("file-upload");
    expect(await settles(openDocument(href))).toBe("stays");
    expect(loads).toHaveLength(1);
    expect(window.location.href).toBe(SHOWN);
  },
);

test.each([
  ["another page", "/workspaces", "/contacts"],
  ["a passage, then another page", "/chat/example?tab=notes#a", "/contacts"],
  [
    "a passage, then another passage",
    "/chat/example?tab=notes#a",
    "/chat/example?tab=notes#b",
  ],
])(
  "whoever stays ends every load asked for meanwhile: %s",
  async (_name, first, second) => {
    releaseWork = holdUnsavedWork("file-upload");
    const opened = [openDocument(first), openDocument(second)];
    expect(await Promise.all(opened.map(settles))).toEqual(["stays", "stays"]);
    expect(loads).toHaveLength(2);
    expect(window.location.href).toBe(SHOWN);
  },
);

test("whoever stays after the router moved on gets the page they had", async () => {
  window.history.replaceState(null, "", "/workspaces");
  releaseWork = holdUnsavedWork("file-upload");
  const guarded = Promise.withResolvers<undefined>();
  startDocument("/workspaces", {
    shown: "/chat/example?tab=notes",
    onStay: () => guarded.resolve(undefined),
  });
  await openDocument("/contacts");
  await guarded.promise;
  expect(window.location.href).toBe(SHOWN);
});

test("a page whose session is over is not gone back to", async () => {
  releaseWork = holdUnsavedWork("file-upload");
  endSessionPage();
  expect(await settles(openDocument("/auth"))).toBe("waits");
});

test("a page nobody keeps waits for the next document", async () => {
  expect(await settles(openDocument("/workspaces"))).toBe("waits");
});
