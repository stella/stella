import { panic } from "better-result";
import { afterEach, expect, test } from "bun:test";
import fc from "fast-check";
import type { Scheduler } from "fast-check";

import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
  PAGE_USER_HEADER,
} from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_FOR_PAGE_READ,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { assertProperty } from "@stll/property-testing";

import {
  finishPageMove,
  holdPageOnlyFor,
  leaveHeldPage,
  memberOfSession,
  readSessionForPage,
  setHoldablePage,
  subscribeToPageHold,
} from "@/lib/account/page-hold";
import type { PageHoldChange } from "@/lib/account/page-hold";
import {
  isSameMember,
  readPageMember,
  setPageMember,
} from "@/lib/account/page-member";
import type { PageMember } from "@/lib/account/page-member";
import { pageMoveFetch, sessionFetch } from "@/lib/account/session-fetch";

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
  setPageMember(null);
});

const sessionOf = (member: PageMember) => ({
  user: { id: member.userId },
  session: { activeOrganizationId: member.organizationId },
});

type OpenPageOptions = {
  /** Decides when a request arrives and when its answer is back. */
  travel?: (label: string) => Promise<void>;
  isAuthFlowPage?: boolean;
  waitLimitMs?: number;
};

/**
 * A page that shows `FIRST`, and the server's side of the browser's session.
 * `browser.member` changes as another tab opens another organization.
 */
const openPage = ({
  travel = async () => await Promise.resolve(),
  isAuthFlowPage = false,
  waitLimitMs = 1000,
}: OpenPageOptions = {}) => {
  const browser: { member: PageMember | null } = { member: FIRST };
  let shown: ReturnType<typeof sessionOf> | null = sessionOf(FIRST);
  setPageMember(FIRST);

  let reading: Promise<void> | undefined;
  // One read at a time, which later callers join, as the query client has it.
  const readSession = async () => {
    reading ??= (async () => {
      const session = await readSessionForPage({
        read: async () => {
          await travel("the session read arrives");
          const { member } = browser;
          await travel("the session read is answered");
          return member === null ? null : sessionOf(member);
        },
        shown: () => shown,
        waitLimitMs,
      });
      reading = undefined;
      shown = session;
      const member = session === null ? null : memberOfSession(session);
      if (member !== null) {
        setPageMember(member);
      }
      holdPageOnlyFor(member);
    })();
    await reading;
  };
  setHoldablePage({ readSession, isAuthFlowPage: () => isAuthFlowPage });

  const changes: PageHoldChange["type"][] = [];
  const stopListening = subscribeToPageHold(({ type }) => {
    changes.push(type);
  });
  cleanups.push(stopListening, () => setHoldablePage(null));

  const isHeld = () => changes.at(-1) === "held";
  /** Each write that reached the server while the page was held. */
  const sentWhileHeld: string[] = [];
  const ranFor = new Map<string, PageMember>();
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const { headers, method, url } = new Request(input, init);
      const { pathname } = new URL(url);
      if (isHeld() && method !== "GET") {
        sentWhileHeld.push(pathname);
      }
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
    isHeld,
    ranFor,
    readSession,
    sentWhileHeld,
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
  const answers: {
    path: string;
    named: PageMember | null;
    status: number;
    /** What the page showed when the caller had its answer. */
    shown: PageMember | null;
  }[] = [];
  const started = steps.map(async (current, index) => {
    await scheduler.schedule(Promise.resolve(), `${current} starts`);
    switch (current) {
      case "save": {
        const path = `/save-${String(index)}`;
        const named = readPageMember();
        const { status } = await save(path);
        answers.push({ path, named, status, shown: page.shownMember() });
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

test("whatever else happens, a page stays until its saves are answered, and stays after a refused one", async () => {
  await assertProperty(
    "whatever else happens, a page stays until its saves are answered, and stays after a refused one",
    fc.asyncProperty(
      fc.scheduler(),
      fc.array(step, { minLength: 1, maxLength: 7 }),
      async (scheduler, steps) => {
        const { answers, page } = await runSteps(scheduler, steps);
        for (const { path, named, status, shown } of answers) {
          expect(shown).toEqual(named);
          // It ran for the member the page showed, or not at all.
          expect(page.ranFor.get(path) ?? null).toEqual(
            status === REFUSED ? null : named,
          );
        }
        expect(page.sentWhileHeld).toEqual([]);
        // A refused read alone never keeps the page.
        if (page.changes.includes("held")) {
          expect(answers.map(({ status }) => status)).toContain(REFUSED);
        }

        await scheduler.waitFor(page.readSession());
        const shown = page.shownMember();
        expect(isSameMember(shown, page.browser.member)).toBe(!page.isHeld());

        // Its own organization brings a held page back to life.
        page.browser.member = shown;
        await scheduler.waitFor(page.readSession());
        expect(page.isHeld()).toBe(false);
        expect((await scheduler.waitFor(save("/after"))).status).toBe(200);
        for (const cleanup of cleanups.splice(0)) {
          cleanup();
        }
      },
    ),
    { numRuns: 200 },
  );
});

test("a page without a refused request follows the browser", async () => {
  const page = openPage();
  page.browser.member = SECOND;
  await page.readSession();
  expect(page.shownMember()).toEqual(SECOND);
  expect(page.changes).toEqual([]);
});

test.each([
  { how: "without a body", read: load },
  { how: "that sends its question", read: async () => await save(SEARCH) },
])(
  "a page whose read $how was refused follows the browser",
  async ({ read }) => {
    const page = openPage();
    page.browser.member = SECOND;
    expect((await read()).status).toBe(REFUSED);
    expect(page.shownMember()).toEqual(SECOND);
    expect((await read()).status).toBe(200);
    expect(page.changes).toEqual([]);
  },
);

test("a read refused on a held page leaves it as it is", async () => {
  const page = openPage();
  page.browser.member = SECOND;
  await save();
  expect((await load()).status).toBe(REFUSED);
  expect(page.shownMember()).toEqual(FIRST);
  expect(page.changes).toEqual(["held"]);
});

test("a held page answers its own saves as the server would", async () => {
  const page = openPage();
  page.browser.member = SECOND;
  const answers = [await save(), await save("/autosave")];
  for (const answer of answers) {
    expect(answer.status).toBe(REFUSED);
    expect(answer.headers.get(SESSION_REFUSED_HEADER)).toBe(
      SESSION_REFUSED_FOR_PAGE,
    );
    expect(await answer.json()).toMatchObject({
      code: PAGE_MEMBER_CHANGED_CODE,
    });
  }
  expect(page.sentWhileHeld).toEqual([]);
});

/** The page's own request to open `member`, as the switcher sends it. */
const openFromPage = async (
  { browser, readSession }: ReturnType<typeof openPage>,
  member: PageMember,
) => {
  const { fetch } = globalThis;
  globalThis.fetch = Object.assign(
    async () => {
      await Promise.resolve();
      browser.member = member;
      return Response.json({});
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
  expect(page.changes).toEqual(["held", "reopened"]);
  expect((await save()).status).toBe(200);
});

test("the organization a page opens itself never holds it", async () => {
  const page = openPage();
  await openFromPage(page, SECOND);
  expect(page.shownMember()).toEqual(SECOND);
  expect((await save()).status).toBe(200);
  expect(page.changes).toEqual([]);
});

test("going on to another page follows the browser", async () => {
  const page = openPage();
  page.browser.member = SECOND;
  await save();
  leaveHeldPage();
  await finishPageMove();
  expect(page.shownMember()).toEqual(SECOND);
  expect(page.changes).toEqual(["held", "left"]);
  expect((await save()).status).toBe(200);
});

test.each([
  { who: "somebody else", member: OTHER_PERSON },
  { who: "nobody", member: null },
])("a held page ends once $who is signed in", async ({ member }) => {
  const page = openPage();
  page.browser.member = SECOND;
  await save();
  page.browser.member = member;
  await page.readSession();
  expect(page.shownMember()).toEqual(member);
  expect(page.changes).toEqual(["held", "left"]);
});

test("a sign-in or onboarding step is not held", async () => {
  const page = openPage({ isAuthFlowPage: true });
  page.browser.member = SECOND;
  expect((await save()).status).toBe(REFUSED);
  await page.readSession();
  expect(page.shownMember()).toEqual(SECOND);
  expect(page.changes).toEqual([]);
});

test("a save without an answer keeps the page for a limited time", async () => {
  const answer = Promise.withResolvers<undefined>();
  const page = openPage({
    travel: async (label) => {
      if (label.startsWith("/save")) {
        await answer.promise;
      }
    },
    waitLimitMs: 20,
  });
  const saving = save();
  page.browser.member = SECOND;
  await page.readSession();
  expect(page.shownMember()).toEqual(SECOND);
  answer.resolve(undefined);
  expect((await saving).status).toBe(REFUSED);
  expect(page.changes).toEqual([]);
});
