import { panic, Result } from "better-result";

import {
  withTestFetch,
  withTestFetchInterceptor,
} from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

export const PUBLISHER_PAGE_FAULTS = [
  "challenge-body",
  "challenge-header",
  "unavailable",
  "retry-after-empty",
  "empty-shell",
  "truncated-json",
] as const;
export type PublisherPageFault = (typeof PUBLISHER_PAGE_FAULTS)[number];

export const isPublisherRefusalFault = (fault: PublisherPageFault): boolean =>
  fault === "challenge-body" ||
  fault === "challenge-header" ||
  fault === "retry-after-empty";

export type PageRequest = {
  url: URL;
  method: string;
  headers: Headers;
  body?: string;
};

type StandInResponseOptions = {
  fault: PublisherPageFault;
  mime?: string | undefined;
};

const standInResponse = ({ fault, mime }: StandInResponseOptions): Response => {
  const headers = new Headers({ "content-type": mime ?? "text/html" });
  switch (fault) {
    case "challenge-body":
      return new Response(
        '<html><body><script src="/_Incapsula_Resource"></script></body></html>',
        { headers: [...headers] },
      );
    case "challenge-header":
      headers.set("CF-Mitigated", "challenge");
      return new Response(null, { headers: [...headers] });
    case "retry-after-empty":
      headers.set("Retry-After", "60");
      return new Response(null, { headers: [...headers] });
    case "empty-shell":
      return new Response("<html><body></body></html>", {
        headers: [...headers],
      });
    case "truncated-json":
      headers.set("content-type", "application/json");
      return new Response('{"items":[', { headers: [...headers] });
    case "unavailable":
      return new Response(
        "<html><body><h1>Przerwa techniczna</h1></body></html>",
        {
          headers: [...headers],
        },
      );
    default:
      fault satisfies never;
      return panic("Unknown publisher page fixture");
  }
};

export type CheckedPageFixture = {
  run: () => Promise<unknown>;
  matches: (request: PageRequest) => boolean;
  /** Stub preflight reads without letting the fixture reach the network. */
  prerequisite?: (request: PageRequest) => Response | undefined;
  /** An independently enrolled fixture installs the non-target responses. */
  enrolled?: true;
  mime?: string;
};

export const pageRequestOf = (
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): PageRequest => {
  const request = input instanceof Request ? input : undefined;
  return {
    url: new URL(input instanceof Request ? input.url : input),
    method: (init?.method ?? request?.method ?? "GET").toUpperCase(),
    headers: new Headers(init?.headers ?? request?.headers),
    ...(typeof init?.body === "string" ? { body: init.body } : {}),
  };
};

export const runCheckedPageFixture = async (
  fixture: CheckedPageFixture,
  fault: PublisherPageFault,
  makeTargetResponse: () => Response = () =>
    standInResponse({ fault, mime: fixture.mime }),
) => {
  const hits: PageRequest[] = [];
  const unexpected: PageRequest[] = [];
  const following: PageRequest[] = [];
  const execution = await withTestFetch(
    asFetchMock(async () => panic("Publisher page fixture escaped its mock")),
    async () =>
      await withTestFetchInterceptor(
        async (input, init, delegate) => {
          const page = pageRequestOf(input, init);
          if (hits.length > 0) {
            following.push(page);
          }
          if (fixture.matches(page)) {
            hits.push(page);
            return makeTargetResponse();
          }
          const served = fixture.prerequisite?.(page);
          if (served !== undefined) {
            return served;
          }
          if (fixture.enrolled === true) {
            return await delegate(input, init);
          }
          unexpected.push(page);
          return new Response("No publisher fixture for this request", {
            status: 400,
          });
        },
        async () =>
          await Result.tryPromise({
            try: fixture.run,
            catch: (error) => error,
          }),
      ),
  );
  return {
    value: execution.isOk() ? execution.value : execution.error,
    hits,
    unexpected,
    following,
  };
};
