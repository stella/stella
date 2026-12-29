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
  page.on("response", onResponse);
  page.on("console", onConsole);
  try {
    const result = await change();
    await expect
      .poll(() => unanswered().map(requestOf), {
        message: "a request the replaced session refused is sent once more",
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      })
      .toEqual([]);
    for (const refusal of responses.filter(isRefusal)) {
      const logged = consoleErrors.find(
        (message) =>
          message.location().url === refusal.url() &&
          REFUSED_CONSOLE_ERROR.test(message.text()) &&
          !repeatedConsoleErrors.has(message),
      );
      if (logged !== undefined) {
        repeatedConsoleErrors.add(logged);
      }
    }
    return result;
  } finally {
    page.off("response", onResponse);
    page.off("console", onConsole);
  }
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
