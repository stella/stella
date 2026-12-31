import type { ConsoleMessage, Page, Request, Response } from "@playwright/test";
import { expect } from "@playwright/test";

import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
} from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED,
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_FOR_PAGE_READ,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";

import { E2E_API_ORIGIN } from "./api";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_1_SECOND_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
} from "./wait-budgets";

const REFUSED_STATUS = 401;
const REFUSED_CONSOLE_ERROR =
  /^Failed to load resource: the server responded with a status of 401 \(Unauthorized\)$/u;

type ResourceError = Pick<ConsoleMessage, "args" | "location" | "text">;
const repeatedConsoleErrors = new WeakSet<ResourceError>();

export const isRepeatedSessionRefusal = (message: ResourceError): boolean =>
  repeatedConsoleErrors.has(message);

const requestOf = (response: RefusedRead) =>
  `${response.request().method()} ${response.url()}`;

const isRefusal = (response: Response) =>
  response.status() === REFUSED_STATUS &&
  response.headers()[SESSION_REFUSED_HEADER] === SESSION_REFUSED;

// Chromium can replay a resource error when a clean tab reloads. Only
// match one echo of the same line at the same location on that tab.
export const matchRefusalConsole = (
  errors: ResourceError[],
  refusal: Pick<Response, "url" | "status">,
  tab?: OriginalTab["tab"],
) => {
  const pattern = refusal.status() === 412 ? PAGE_ERROR : REFUSED_CONSOLE_ERROR;
  const matches = (message: ResourceError) =>
    message.location().url === refusal.url() &&
    (tab !== "chat" || message.args().length === 0) &&
    pattern.test(message.text()) &&
    !repeatedConsoleErrors.has(message);
  const first = errors.find(matches);
  if (!first) {
    return;
  }
  repeatedConsoleErrors.add(first);
  if (tab === "chat") {
    const { line, column } = first.location();
    const echo = errors.find(
      (message) =>
        matches(message) &&
        message.location().line === line &&
        message.location().column === column,
    );
    if (echo) {
      repeatedConsoleErrors.add(echo);
    }
  }
};

const observePage = (page: Page) => {
  const responses: Response[] = [];
  const consoleErrors: ConsoleMessage[] = [];
  const onResponse = (response: Response) => {
    responses.push(response);
  };
  const onConsole = (message: ConsoleMessage) => {
    if (message.type() === "error") {
      consoleErrors.push(message);
    }
  };
  page.on("response", onResponse);
  page.on("console", onConsole);
  return {
    responses,
    consoleErrors,
    [Symbol.dispose]() {
      page.off("response", onResponse);
      page.off("console", onConsole);
    },
  };
};

/**
 * Runs `change`, which replaces the page's session. A request already on its
 * way still names the session before: the server refuses it without running
 * it, and the page sends it once more (`src/lib/account/session-fetch.ts`).
 * The browser logs such a refusal on some runs only. It is no error of the
 * page once the same request was answered; one that never was stays an error.
 */
export const whileSessionIsReplaced = async <T>(
  page: Page,
  change: () => Promise<T>,
): Promise<T> => {
  using observed = observePage(page);
  const { responses } = observed;
  /** The refusals nothing answered yet: each needs a later answer of its own. */
  const unanswered = () => {
    const left: Response[] = [];
    for (const response of responses) {
      if (isRefusal(response)) {
        left.push(response);
      } else if (response.ok()) {
        const index = left.findIndex(
          (refusal) => requestOf(refusal) === requestOf(response),
        );
        left.splice(index, index === -1 ? 0 : 1);
      }
    }
    return left;
  };

  const result = await change();
  await expect
    .poll(() => unanswered().map(requestOf), {
      message: "a request the replaced session refused is sent once more",
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    })
    .toEqual([]);
  for (const refusal of responses.filter(isRefusal)) {
    matchRefusalConsole(observed.consoleErrors, refusal);
  }
  return result;
};

const ROLE = "/api/auth/organization/get-active-member-role";
const MEMBER = "/api/auth/organization/get-active-member";
const NAVIGATION = "/v1/workspaces/navigation?statusScope=active";
const DRAFT = "empty chat draft";
const MESSAGES =
  /^\/v1\/chat\/threads\/[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\/messages\?allowMissingThread=true&placeChoice=offered$/u;

// The empty composer creates its own UUID on every mount.
const readKey = (response: Pick<Response, "url">) => {
  const { pathname, search } = new URL(response.url());
  const path = pathname + search;
  return MESSAGES.test(path) ? DRAFT : path;
};
const MAX_OVERLAPPING_READS = 3;
const PAGE_ERROR =
  /^Failed to load resource: the server responded with a status of 412 \(Precondition Failed\)$/u;

/** The browser drops the bodies of a document once the page has left it. */
type RefusalBody = { type: "read"; text: string } | { type: "gone" };

const readRefusalBody = async (response: Response): Promise<RefusalBody> => {
  try {
    return { type: "read", text: await response.text() };
  } catch {
    return { type: "gone" };
  }
};

/** A refused send refreshes the sidebar if its list is mounted. */
export const watchChatListRefresh = (page: Page, organizationId: string) => {
  const observed = observePage(page);
  return {
    [Symbol.dispose]() {
      observed[Symbol.dispose]();
    },
    check() {
      const failures = observed.responses.filter((response) => {
        const url = new URL(response.url());
        return (
          url.origin === E2E_API_ORIGIN &&
          url.pathname === "/v1/chat/threads" &&
          response.status() >= 400
        );
      });
      expect(failures.length).toBeLessThanOrEqual(MAX_OVERLAPPING_READS);
      for (const response of failures) {
        expect(response.request().method()).toBe("GET");
        expect(response.request().headers()[PAGE_ORGANIZATION_HEADER]).toBe(
          organizationId,
        );
        expect(response.status()).toBe(412);
        expect(response.headers()[SESSION_REFUSED_HEADER]).toBe(
          SESSION_REFUSED_FOR_PAGE,
        );
        matchRefusalConsole(observed.consoleErrors, response);
      }
    },
  };
};

type OriginalTab = { tab: "contacts" | "chat"; organizationId: string };

type RefusedRead = Pick<Response, "url" | "status" | "headers"> & {
  request: () => Pick<Request, "method" | "headers">;
};

type ReadPolicy =
  | { tab: OriginalTab["tab"] }
  | { tab: "document"; postReads: ReadonlySet<string> };

export const checkRefusals = (
  refused: readonly { response: RefusedRead; organizationId: string }[],
  policy: ReadPolicy,
) => {
  const counts = new Map<string, number>();
  for (const { response, organizationId } of refused) {
    const { origin, pathname } = new URL(response.url());
    const path = policy.tab === "document" ? pathname : readKey(response);
    const request = response.request();
    expect(origin).toBe(E2E_API_ORIGIN);
    expect(request.headers()[PAGE_ORGANIZATION_HEADER], path).toBe(
      organizationId,
    );
    const member = path === ROLE || path === MEMBER;
    if (policy.tab === "document") {
      expect(
        request.method() === "GET" || policy.postReads.has(requestOf(response)),
        path,
      ).toBe(true);
    } else {
      expect(request.method(), path).toBe("GET");
      expect(
        member ||
          path === NAVIGATION ||
          (policy.tab === "chat" && path === DRAFT),
        path,
      ).toBe(true);
    }
    const pageChanged = policy.tab === "document" || member;
    expect(response.status(), path).toBe(pageChanged ? 412 : REFUSED_STATUS);
    const header = response.headers()[SESSION_REFUSED_HEADER];
    if (policy.tab === "document") {
      expect(
        [SESSION_REFUSED_FOR_PAGE, SESSION_REFUSED_FOR_PAGE_READ],
        path,
      ).toContain(header);
    } else {
      expect(header, path).toBe(
        member ? SESSION_REFUSED_FOR_PAGE : SESSION_REFUSED,
      );
    }
    // The spare chat may echo a console line, never the request.
    const key = `${organizationId}:${path}`;
    const count = (counts.get(key) ?? 0) + 1;
    expect(count, path).toBeLessThanOrEqual(
      policy.tab === "chat" ? 1 : MAX_OVERLAPPING_READS,
    );
    counts.set(key, count);
  }
};

const missingReads = (
  refused: Response[],
  returned: Response[],
  { tab, organizationId }: OriginalTab,
) => {
  const answers = new Set(
    returned
      .filter(
        (response) =>
          response.status() === 200 &&
          response.request().method() === "GET" &&
          new URL(response.url()).origin === E2E_API_ORIGIN &&
          response.request().headers()[PAGE_ORGANIZATION_HEADER] ===
            organizationId,
      )
      .map(readKey),
  );
  // On a fresh chat page the protected route seeds the role from this read.
  // The journey also checks the active organization in the reopened chat.
  if (tab === "chat" && answers.has("/v1/me/two-factor-requirement")) {
    answers.add(ROLE);
  }
  return refused.map(readKey).filter((key) => !answers.has(key));
};

export const watchOrganizationReturn = (page: Page, original: OriginalTab) => {
  const observed = observePage(page);
  const { responses } = observed;
  const writes: (string | undefined)[] = [];
  const otherOrganizations = new Set<string>();
  const checkOrganization = (request: Request) => {
    const id = request.headers()[PAGE_ORGANIZATION_HEADER];
    if (
      request.method() === "PUT" &&
      request.url() === `${E2E_API_ORIGIN}/v1/contacts`
    ) {
      writes.push(id);
    }
    if (id && id !== original.organizationId) {
      otherOrganizations.add(new URL(request.url()).pathname);
    }
  };
  page.on("request", checkOrganization);
  return {
    [Symbol.dispose]() {
      page.off("request", checkOrganization);
      observed[Symbol.dispose]();
    },
    returning() {
      const start = responses.length;
      const refused = responses.filter((response) => response.status() >= 400);
      checkRefusals(
        refused.map((response) => ({
          response,
          organizationId: original.organizationId,
        })),
        original,
      );
      return async () => {
        await expect
          .poll(() => missingReads(refused, responses.slice(start), original), {
            timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
          })
          .toEqual([]);
        expect(writes).toEqual(
          original.tab === "contacts" ? [original.organizationId] : [],
        );
        expect(otherOrganizations).toEqual(new Set());
        expect(
          responses
            .slice(start)
            .filter((response) => response.status() >= 400)
            .map(requestOf),
        ).toEqual([]);
        for (const failure of refused) {
          matchRefusalConsole(observed.consoleErrors, failure, original.tab);
        }
      };
    },
  };
};

// A read overlaps a switch if sent before it ended and still unanswered
// when it began. Pin each request to the page that sent it, even if its
// response arrives after another navigation.
export const watchPageRefusals = (
  page: Page,
  organizations: readonly string[],
  started: () => number,
  ended: () => number,
) => {
  const consoleErrors: ConsoleMessage[] = [];
  const refused: {
    response: Response;
    body: Promise<RefusalBody>;
    document: number;
    organizationId: string;
  }[] = [];
  const unexpected: string[] = [];
  const pageAtSend = new WeakMap<
    Request,
    { index: number; document: number }
  >();
  let documents = 0;
  page.on("domcontentloaded", () => {
    documents += 1;
  });
  page.on("request", (request) => {
    pageAtSend.set(request, { index: ended(), document: documents });
  });
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      message.args().length === 0 &&
      PAGE_ERROR.test(message.text())
    ) {
      consoleErrors.push(message);
    }
  });
  page.on("response", (response) => {
    if (response.status() !== 412) {
      return;
    }
    // Requests already in flight when observation began belong to the first page.
    const sent = pageAtSend.get(response.request()) ?? {
      index: 0,
      document: 0,
    };
    const organizationId = organizations[sent.index];
    if (organizationId === undefined || started() <= sent.index) {
      // Named for the reader only: a page that sends an earlier organization by
      // mistake must stay unexpected.
      const named = organizations.indexOf(
        response.request().headers()[PAGE_ORGANIZATION_HEADER] ?? "",
      );
      unexpected.push(
        [
          requestOf(response),
          named === -1
            ? "names no organization the page leaves"
            : `names organization ${named + 1} the page leaves`,
          `counted after ${sent.index} of ${started()} started switches`,
          `sent by document ${sent.document} of ${documents}`,
        ].join(", "),
      );
      return;
    }
    refused.push({
      response,
      document: sent.document,
      organizationId,
      body: readRefusalBody(response),
    });
  });
  return {
    unexpected,
    checkRefusals: async (postReads: ReadonlySet<string>) => {
      // First: such a read also leaves its console line over, which does not
      // say that no switch explains it.
      expect(unexpected, "refused reads no switch explains").toEqual([]);
      checkRefusals(refused, { tab: "document", postReads });
      for (const { response, body, document } of refused) {
        const { pathname } = new URL(response.url());
        const answer = await body;
        if (answer.type === "read") {
          expect(JSON.parse(answer.text), pathname).toMatchObject({
            code: PAGE_MEMBER_CHANGED_CODE,
          });
        } else {
          expect(
            documents,
            `${pathname}: unread on the document that sent it`,
          ).toBeGreaterThan(document);
        }
        await markPageRefusal(consoleErrors, response.url());
      }
    },
  };
};

/** The reads of a matter's page that the API takes as POST: stored
 * justifications by row, and a page of the matter's files. */
export const matterReadsSentAsPost = (workspaceId: string) =>
  new Set([
    `POST ${E2E_API_ORIGIN}/v1/workspaces/${workspaceId}/justifications/query`,
    `POST ${E2E_API_ORIGIN}/v1/entities/${workspaceId}/query-window`,
  ]);

/**
 * Watches a page that switches its organization itself and leaves
 * `organizations` in order. A read it sent for the one it leaves may still be
 * on its way when the server opens the next one, which refuses it. A refusal
 * in the organization it ends in is unexpected.
 */
export const watchOwnSwitches = (
  page: Page,
  organizations: readonly string[],
) => {
  const activate = `${E2E_API_ORIGIN}/api/auth/organization/set-active`;
  let started = 0;
  let switched = 0;
  let navigated = 0;
  const refusals = watchPageRefusals(
    page,
    organizations,
    () => started,
    () => navigated,
  );
  // The page changes its address before it loads the next document, and may
  // still read in between: only the load itself ends it.
  let isLoading = false;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url() === activate) {
      started += 1;
    }
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      isLoading = true;
    }
  });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame() && isLoading) {
      isLoading = false;
      navigated = started;
    }
  });
  page.on("response", (response) => {
    if (
      response.request().method() === "POST" &&
      response.url() === activate &&
      response.ok()
    ) {
      switched += 1;
    }
  });
  return { ...refusals, started: () => started, switched: () => switched };
};

// The browser reports the response and its console line separately.
export const markPageRefusal = async (
  consoleErrors: readonly ConsoleMessage[],
  url: string,
) => {
  await expect
    .poll(
      () => {
        const logged = consoleErrors.find(
          (message) =>
            message.location().url === url &&
            !repeatedConsoleErrors.has(message),
        );
        if (logged) {
          repeatedConsoleErrors.add(logged);
        }
        return logged !== undefined;
      },
      {
        message: "each page refusal has its own console line",
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_1_SECOND_MS,
        intervals: [25],
      },
    )
    .toBe(true);
};
