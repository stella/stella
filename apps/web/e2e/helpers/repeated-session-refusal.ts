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

const repeatedConsoleErrors = new WeakSet<ConsoleMessage>();

export const isRepeatedSessionRefusal = (message: ConsoleMessage): boolean =>
  repeatedConsoleErrors.has(message);

const requestOf = (response: Response) =>
  `${response.request().method()} ${response.url()}`;

const isRefusal = (response: Response) =>
  response.status() === REFUSED_STATUS &&
  response.headers()[SESSION_REFUSED_HEADER] === SESSION_REFUSED;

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
    matchConsole(refusal: Response, pattern: RegExp) {
      const logged = consoleErrors.find(
        (message) =>
          message.location().url === refusal.url() &&
          pattern.test(message.text()) &&
          !repeatedConsoleErrors.has(message),
      );
      if (logged !== undefined) {
        repeatedConsoleErrors.add(logged);
      }
    },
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
    observed.matchConsole(refusal, REFUSED_CONSOLE_ERROR);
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
const readKey = (response: Response) => {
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
        observed.matchConsole(response, PAGE_ERROR);
      }
    },
  };
};

type OriginalTab = { tab: "contacts" | "chat"; organizationId: string };

const checkRefusals = (
  failures: Response[],
  { tab, organizationId }: OriginalTab,
) => {
  const counts = new Map<string, number>();
  for (const response of failures) {
    const { origin } = new URL(response.url());
    const path = readKey(response);
    expect(origin).toBe(E2E_API_ORIGIN);
    expect(response.request().method(), path).toBe("GET");
    expect(response.request().headers()[PAGE_ORGANIZATION_HEADER], path).toBe(
      organizationId,
    );
    const member = path === ROLE || path === MEMBER;
    expect(
      member || path === NAVIGATION || (tab === "chat" && path === DRAFT),
      path,
    ).toBe(true);
    expect(response.status(), path).toBe(member ? 412 : REFUSED_STATUS);
    expect(response.headers()[SESSION_REFUSED_HEADER], path).toBe(
      member ? SESSION_REFUSED_FOR_PAGE : SESSION_REFUSED,
    );
    // A tab can reload before the request returns. Allow overlapping
    // refreshes, but a loop must still fail the journey.
    const count = (counts.get(path) ?? 0) + 1;
    expect(count, path).toBeLessThanOrEqual(MAX_OVERLAPPING_READS);
    counts.set(path, count);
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
      checkRefusals(refused, original);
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
          observed.matchConsole(
            failure,
            failure.status() === 412 ? PAGE_ERROR : REFUSED_CONSOLE_ERROR,
          );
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
      unexpected.push(requestOf(response));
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
      const counts = new Map<string, number>();
      for (const { response, body, document, organizationId } of refused) {
        const request = response.request();
        const { origin, pathname } = new URL(response.url());
        expect(origin).toBe(E2E_API_ORIGIN);
        expect(
          request.method() === "GET" || postReads.has(requestOf(response)),
          pathname,
        ).toBe(true);
        expect(request.headers()[PAGE_ORGANIZATION_HEADER], pathname).toBe(
          organizationId,
        );
        expect(
          [SESSION_REFUSED_FOR_PAGE, SESSION_REFUSED_FOR_PAGE_READ],
          pathname,
        ).toContain(response.headers()[SESSION_REFUSED_HEADER]);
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
        const key = `${organizationId}:${pathname}`;
        const count = (counts.get(key) ?? 0) + 1;
        expect(count, pathname).toBeLessThanOrEqual(MAX_OVERLAPPING_READS);
        counts.set(key, count);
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
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url() === activate) {
      started += 1;
    }
  });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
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
