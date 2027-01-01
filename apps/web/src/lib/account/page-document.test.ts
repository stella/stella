import { panic } from "better-result";
import { afterEach, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { Scheduler } from "fast-check";

import { CHAT_COMMAND_ID_HEADER } from "@stll/api-contract/chat-command";
import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
  PAGE_USER_HEADER,
} from "@stll/api-contract/page-member";
import type { PageMember } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_FOR_PAGE_READ,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { assertProperty } from "@stll/property-testing";

import {
  claimPage,
  isNewDocumentAt,
  isPageHeld,
  leaveHeldPage,
  memberOfSession,
  openNextDocument,
  readPageMember,
  readSessionForPage,
  setPageHost,
  subscribeToPageHold,
} from "@/lib/account/page-document";
import type { PageHoldChange } from "@/lib/account/page-document";
import { testPageHost } from "@/lib/account/page-document.test-fixtures";
import { isSameMember } from "@/lib/account/page-member";
import {
  chatCommandFetch,
  pageMoveFetch,
  sessionFetch,
} from "@/lib/account/session-fetch";

const ORIGIN = "https://api.example.test";
const TIMEOUT = { type: "total", ms: 30_000 } as const;
const FIRST: PageMember = { userId: "ada", organizationId: "first" };
const SECOND: PageMember = { userId: "ada", organizationId: "second" };
const OTHER_PERSON: PageMember = { userId: "bob", organizationId: "first" };
const REFUSED = 412;
/** A route that only reads and takes its question as a body. */
const SEARCH = "/search";

const originalFetch = globalThis.fetch;
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  globalThis.fetch = originalFetch;
});

const sessionOf = (member: PageMember) => ({
  user: { id: member.userId },
  session: { activeOrganizationId: member.organizationId },
});

type OpenPageOptions = {
  /** Decides when a request arrives and when its answer is back. */
  travel?: (label: string) => Promise<void>;
};

/**
 * A page of `FIRST`, and the server's side of the browser's session.
 * `browser.member` changes as another tab opens another organization.
 */
const openPage = ({
  travel = async () => await Promise.resolve(),
}: OpenPageOptions = {}) => {
  const browser: { member: PageMember | null } = { member: FIRST };
  const tab: { step: string | null; opened: string[]; typed: boolean } = {
    step: null,
    opened: [],
    typed: false,
  };
  let shown: ReturnType<typeof sessionOf> | null = sessionOf(FIRST);

  let reading: Promise<void> | undefined;
  // One read at a time, which later callers join, as the query client has it.
  const readSession = async () => {
    reading ??= (async () => {
      shown = await readSessionForPage({
        read: async () => {
          await travel("the session read arrives");
          const { member } = browser;
          await travel("the session read is answered");
          return member === null ? null : sessionOf(member);
        },
        shown: () => shown,
      });
      reading = undefined;
    })();
    await reading;
  };
  setPageHost(
    testPageHost({
      readSession,
      authFlowStep: () => tab.step,
      openDocument: async (href) => {
        await Promise.resolve();
        tab.opened.push(href);
      },
      isTypedTextHeld: () => tab.typed,
    }),
  );
  claimPage(FIRST);

  const changes: PageHoldChange[] = [];
  const stopListening = subscribeToPageHold((change) => {
    changes.push(change);
  });
  cleanups.push(stopListening, () => setPageHost(null));

  const ranFor = new Map<string, PageMember>();
  const namedBy = new Map<string, PageMember>();
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const { headers, url } = new Request(input, init);
      const { pathname } = new URL(url);
      namedBy.set(pathname, {
        userId: headers.get(PAGE_USER_HEADER) ?? "",
        organizationId: headers.get(PAGE_ORGANIZATION_HEADER),
      });
      await travel(`${pathname} arrives`);
      const { member } = browser;
      const isNamed =
        member?.userId === headers.get(PAGE_USER_HEADER) &&
        member.organizationId === headers.get(PAGE_ORGANIZATION_HEADER);
      if (member !== null && isNamed) {
        ranFor.set(pathname, member);
      }
      await travel(`${pathname} is answered`);
      return isNamed
        ? Response.json({})
        : Response.json(
            { code: PAGE_MEMBER_CHANGED_CODE },
            {
              status: REFUSED,
              headers: {
                [SESSION_REFUSED_HEADER]:
                  pathname === SEARCH
                    ? SESSION_REFUSED_FOR_PAGE_READ
                    : SESSION_REFUSED_FOR_PAGE,
              },
            },
          );
    },
    { preconnect: originalFetch.preconnect },
  );
  return {
    browser,
    changes,
    changeTypes: () => changes.map(({ type }) => type),
    namedBy,
    ranFor,
    readSession,
    tab,
    shownMember: () => (shown === null ? null : memberOfSession(shown)),
  };
};

const save = async (path = "/save") =>
  await sessionFetch(`${ORIGIN}${path}`, {
    method: "POST",
    body: "what the person typed",
    timeout: TIMEOUT,
  });

const load = async () =>
  await sessionFetch(`${ORIGIN}/load`, { timeout: TIMEOUT });

const step = fc.constantFrom(
  "save",
  "load",
  "open first",
  "open second",
  "read session",
);
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

const runSteps = async (scheduler: Scheduler, steps: readonly Step[]) => {
  const page = openPage({
    travel: async (label) => await scheduler.schedule(Promise.resolve(), label),
  });
  const answers: { path: string; status: number }[] = [];
  const started = steps.map(async (current, index) => {
    await scheduler.schedule(Promise.resolve(), `${current} starts`);
    switch (current) {
      case "save": {
        const path = `/save-${String(index)}`;
        const { status } = await save(path);
        answers.push({ path, status });
        break;
      }
      case "load":
        await load();
        break;
      case "open first":
        page.browser.member = FIRST;
        break;
      case "open second":
        page.browser.member = SECOND;
        break;
      case "read session":
        await page.readSession();
        break;
      default:
        current satisfies never;
        panic("Unhandled step");
    }
  });
  await scheduler.waitFor(Promise.all(started));
  return { answers, page };
};

test("whatever happens, a page keeps its member, and its saves run for them or not at all", async () => {
  await assertProperty(
    "whatever happens, a page keeps its member, and its saves run for them or not at all",
    fc.property(
      fc.scheduler(),
      fc.array(step, { minLength: 1, maxLength: 7 }),
      async (scheduler, steps) => {
        const { answers, page } = await runSteps(scheduler, steps);
        for (const { path, status } of answers) {
          expect(page.namedBy.get(path)).toEqual(FIRST);
          expect(page.ranFor.get(path) ?? null).toEqual(
            status === REFUSED ? null : FIRST,
          );
        }
        // Whoever hears that a save was refused hears it on a held page.
        if (answers.some(({ status }) => status === REFUSED)) {
          expect(page.changes).toContainEqual(
            expect.objectContaining({ type: "held", reason: "save-refused" }),
          );
        }
        // Until the page is reopened, it keeps saying that a save was refused.
        for (const [index, change] of page.changes.entries()) {
          const before = page.changes[index - 1];
          if (before?.type === "held" && change.type === "held") {
            expect([before.reason, change.reason]).not.toEqual([
              "save-refused",
              "elsewhere",
            ]);
          }
        }

        await scheduler.waitFor(page.readSession());
        expect(page.shownMember()).toEqual(FIRST);
        expect(readPageMember()).toEqual(FIRST);
        expect(isPageHeld()).toBe(!isSameMember(page.browser.member, FIRST));

        // Its own organization brings a held page back to life.
        page.browser.member = FIRST;
        await scheduler.waitFor(page.readSession());
        expect(isPageHeld()).toBe(false);
        expect((await scheduler.waitFor(save("/after"))).status).toBe(200);
        expect(page.tab.opened).toEqual([]);
        for (const cleanup of cleanups.splice(0)) {
          cleanup();
        }
      },
    ),
    { numRuns: 200 },
  );
});

test("a page stays its member's when the browser opens another organization", async () => {
  const page = openPage();
  page.browser.member = SECOND;
  await page.readSession();
  expect(page.shownMember()).toEqual(FIRST);
  expect(page.changes).toEqual([
    {
      type: "held",
      member: FIRST,
      reason: "elsewhere",
      otherOrganizationId: "second",
    },
  ]);
});

test.each([
  { how: "without a body", read: load },
  { how: "that sends its question", read: async () => await save(SEARCH) },
])("a refused read $how holds the page, and no save", async ({ read }) => {
  const page = openPage();
  page.browser.member = SECOND;
  expect((await read()).status).toBe(REFUSED);
  expect(page.shownMember()).toEqual(FIRST);
  expect(page.changes).toMatchObject([{ type: "held", reason: "elsewhere" }]);
});

test("a refused message is distinct from a refused save and survives background reads", async () => {
  const page = openPage();
  page.browser.member = SECOND;
  await page.readSession();
  expect(
    (
      await chatCommandFetch(`${ORIGIN}/chat`, {
        method: "POST",
        body: "Question",
        headers: { [CHAT_COMMAND_ID_HEADER]: "command" },
        timeout: TIMEOUT,
      })
    ).status,
  ).toBe(REFUSED);
  await load();
  expect(page.changes.at(-1)).toMatchObject({
    type: "held",
    reason: "send-refused",
  });
  await save();
  expect(page.changes.at(-1)).toMatchObject({
    type: "held",
    reason: "save-refused",
  });
  expect(page.ranFor.size).toBe(0);
});

test("a save refused on a held page is said once", async () => {
  const page = openPage();
  page.browser.member = SECOND;
  await page.readSession();
  expect((await save()).status).toBe(REFUSED);
  expect((await save("/autosave")).status).toBe(REFUSED);
  expect((await load()).status).toBe(REFUSED);
  expect(page.ranFor.size).toBe(0);
  expect(page.changes).toMatchObject([
    { type: "held", reason: "elsewhere" },
    { type: "held", reason: "save-refused" },
  ]);
});

/** The page's own request to open `member`, as the switcher sends it. */
const openFromPage = async (
  { browser, readSession }: ReturnType<typeof openPage>,
  member: PageMember,
  status = 200,
) => {
  const { fetch } = globalThis;
  globalThis.fetch = Object.assign(
    async () => {
      await Promise.resolve();
      if (status === 200) {
        browser.member = member;
      }
      return Response.json({}, { status });
    },
    { preconnect: originalFetch.preconnect },
  );
  await pageMoveFetch(`${ORIGIN}/organization/set-active`, {
    method: "POST",
    timeout: TIMEOUT,
  });
  globalThis.fetch = fetch;
  await readSession();
};

test("a held page opens its organization again, and saves go out", async () => {
  const page = openPage();
  page.browser.member = SECOND;
  await save();
  await openFromPage(page, FIRST);
  expect(page.changeTypes()).toEqual(["held", "reopened"]);
  expect((await save()).status).toBe(200);
});

test("a held page that may not open its organization stays held", async () => {
  const page = openPage();
  page.browser.member = SECOND;
  await save();
  await openFromPage(page, FIRST, 403);
  expect(page.changeTypes()).toEqual(["held"]);
  expect(isPageHeld()).toBe(true);
});

test("the organization a page opens itself loads as a new document", async () => {
  const page = openPage();
  await openFromPage(page, SECOND);
  expect(isNewDocumentAt("/")).toBe(true);
  expect(readPageMember()).toEqual(FIRST);
  expect(page.changes).toEqual([]);
});

test("a page that could not open another organization goes on", async () => {
  const page = openPage();
  await openFromPage(page, SECOND, 403);
  expect(isNewDocumentAt("/")).toBe(false);
  expect((await save()).status).toBe(200);
  expect(page.changes).toEqual([]);
});

test("another page after a held one is a new document", async () => {
  const page = openPage();
  page.browser.member = SECOND;
  await save();
  expect(isNewDocumentAt("/")).toBe(false);
  leaveHeldPage();
  expect(isNewDocumentAt("/")).toBe(true);
  expect(page.changeTypes()).toEqual(["held", "left"]);
});

test("a document opened from a page ends it", async () => {
  const page = openPage();
  await openNextDocument("/next");
  expect(page.tab.opened).toEqual(["/next"]);
  expect(isNewDocumentAt("/")).toBe(true);
});

test("somebody else's session ends the page", async () => {
  const page = openPage();
  page.browser.member = SECOND;
  await save();
  page.browser.member = OTHER_PERSON;
  await page.readSession();
  expect(page.shownMember()).toEqual(OTHER_PERSON);
  expect(isNewDocumentAt("/")).toBe(true);
  expect(page.changeTypes()).toEqual(["held", "left"]);
  // Until the next document loads, requests still name the page's member.
  expect((await save()).status).toBe(REFUSED);
  expect(page.namedBy.get("/save")).toEqual(FIRST);
});

test("a page whose session ended waits for whoever signs in next", async () => {
  const page = openPage();
  page.browser.member = SECOND;
  await save();
  page.browser.member = null;
  await page.readSession();
  expect(page.shownMember()).toBeNull();
  expect(isPageHeld()).toBe(false);
  page.browser.member = SECOND;
  await page.readSession();
  expect(isPageHeld()).toBe(true);
});

test("a sign-in or onboarding step finishes in its page, and the next one is new", async () => {
  const page = openPage();
  page.tab.step = "/onboarding";
  page.browser.member = SECOND;
  await page.readSession();
  expect(page.shownMember()).toEqual(SECOND);
  expect(isPageHeld()).toBe(false);
  expect(isNewDocumentAt("/onboarding")).toBe(false);
  expect(isNewDocumentAt("/")).toBe(true);
  // What is left of the step belongs to whoever takes it.
  expect(readPageMember()).toBeNull();
});

const WITHOUT_ORGANIZATION: PageMember = {
  userId: "ada",
  organizationId: null,
};

test("a page with typed text stays when its person has no organization open", async () => {
  const page = openPage();
  page.tab.typed = true;
  page.browser.member = WITHOUT_ORGANIZATION;
  await page.readSession();
  await page.readSession();
  expect(page.shownMember()).toEqual(FIRST);
  expect((await save()).status).toBe(REFUSED);
  expect(page.changes).toEqual([
    { type: "held", member: FIRST, reason: "no-organization" },
  ]);

  page.browser.member = SECOND;
  await page.readSession();
  expect(page.changes.at(-1)).toEqual({
    type: "held",
    member: FIRST,
    reason: "elsewhere",
    otherOrganizationId: "second",
  });
});

test("a page without typed text ends when its person has no organization open", async () => {
  const page = openPage();
  page.browser.member = WITHOUT_ORGANIZATION;
  await page.readSession();
  expect(page.shownMember()).toEqual(WITHOUT_ORGANIZATION);
  expect(isNewDocumentAt("/")).toBe(true);
  expect(page.changeTypes()).toEqual(["emptied"]);
});

test("text typed after the person's organization was closed keeps the page", async () => {
  const page = openPage();
  page.browser.member = WITHOUT_ORGANIZATION;
  await page.readSession();
  page.tab.typed = true;
  expect(isNewDocumentAt("/")).toBe(false);
  expect(isPageHeld()).toBe(true);
  expect(page.shownMember()).toEqual(WITHOUT_ORGANIZATION);
  expect(page.changes.at(-1)).toEqual({
    type: "held",
    member: FIRST,
    reason: "no-organization",
  });

  // Whoever has answered for the text leaves with it.
  leaveHeldPage();
  await page.readSession();
  expect(isNewDocumentAt("/")).toBe(true);
});

test("a refused save keeps the text typed after the person's organization was closed", async () => {
  const page = openPage();
  page.browser.member = WITHOUT_ORGANIZATION;
  await page.readSession();
  page.tab.typed = true;
  expect((await save()).status).toBe(REFUSED);
  expect(isPageHeld()).toBe(true);
  expect(page.changeTypes()).toEqual(["emptied", "held"]);
});

test("a page with text typed since is reopened with its organization", async () => {
  const page = openPage();
  page.browser.member = WITHOUT_ORGANIZATION;
  await page.readSession();
  page.tab.typed = true;
  page.browser.member = FIRST;
  await page.readSession();
  expect(isPageHeld()).toBe(false);
  expect(isNewDocumentAt("/")).toBe(false);
  expect(page.changeTypes()).toEqual(["emptied", "reopened"]);
  expect((await save()).status).toBe(200);
});

test("a session that ends on an empty page shows no notice of a hold", async () => {
  const page = openPage();
  page.browser.member = WITHOUT_ORGANIZATION;
  await page.readSession();
  page.tab.typed = true;
  page.browser.member = null;
  await page.readSession();
  expect(isNewDocumentAt("/")).toBe(false);
  expect(page.changeTypes()).toEqual(["emptied", "reopened"]);
});

test("text typed once another person signed in never keeps the page", async () => {
  const page = openPage();
  page.browser.member = WITHOUT_ORGANIZATION;
  await page.readSession();
  page.browser.member = OTHER_PERSON;
  await page.readSession();
  page.tab.typed = true;
  page.browser.member = WITHOUT_ORGANIZATION;
  await page.readSession();
  expect(isPageHeld()).toBe(false);
  expect(isNewDocumentAt("/")).toBe(true);
});

test("a page never ends under text its own person typed", async () => {
  const event = fc.constantFrom(
    "type",
    "store",
    "close the organization",
    "open another",
    "open the first",
    "end the session",
    "read the session",
    "save",
  );
  await assertProperty(
    "a page never ends under text its own person typed",
    fc.property(
      fc.array(event, { minLength: 6, maxLength: 16 }),
      async (events) => {
        const page = openPage();
        const run = {
          type: () => {
            page.tab.typed = true;
          },
          store: () => {
            page.tab.typed = false;
          },
          "close the organization": () => {
            page.browser.member = WITHOUT_ORGANIZATION;
          },
          "open another": () => {
            page.browser.member = SECOND;
          },
          "open the first": () => {
            page.browser.member = FIRST;
          },
          "end the session": () => {
            page.browser.member = null;
          },
          "read the session": page.readSession,
          save: async () => {
            const { status } = await save();
            // Read before anything asks whether the page ends.
            if (status === REFUSED && page.tab.typed && page.browser.member) {
              expect(isPageHeld()).toBe(true);
            }
          },
        } as const satisfies Record<(typeof events)[number], () => unknown>;
        for (const name of events) {
          await run[name]();
        }
        expect(page.tab.typed && isNewDocumentAt("/")).toBe(false);
      },
    ),
  );
});

test("only the first member with an open organization claims a document", () => {
  const page = openPage();
  setPageHost(null);
  setPageHost(
    testPageHost({
      readSession: page.readSession,
      authFlowStep: () => page.tab.step,
    }),
  );
  claimPage({ userId: "ada", organizationId: null });
  expect(readPageMember()).toBeNull();
  page.tab.step = "/auth";
  claimPage(FIRST);
  expect(readPageMember()).toBeNull();
  page.tab.step = null;
  claimPage(FIRST);
  claimPage(SECOND);
  expect(readPageMember()).toEqual(FIRST);
});
