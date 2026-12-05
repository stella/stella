import { Result } from "better-result";
import { afterEach, expect, mock, spyOn, test } from "bun:test";

import { SbirkaUpstreamUnavailableError } from "@stll/business-registries/sbirka";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { outboundRequests } from "@/api/lib/safe-outbound-fetch";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

import {
  createSbirkaFilingsCache,
  createSbirkaTransport,
} from "./sbirka-access";

const publicIco = "99000008";
const publicSubject = "10001";
const filing = {
  id: "cz-sbirka:90000001:10001:70001",
  reference: "B 99999/SL315/MSPH",
  types: ["účetní závěrka", "výroční zpráva"],
  note: null,
  createdOn: "2026-03-10",
  receivedOn: null,
  filedOn: null,
  pages: null,
  hasDigitalCopy: true,
  sourceUrl:
    "https://or.justice.cz/ias/ui/vypis-sl-detail?dokument=90000001&subjektId=10001&spis=70001",
};

afterEach(() => {
  mock.restore();
});

const caller = (userId: string) => ({
  actor: { userId, organizationId: `org-${userId}` },
  permit: grantThirdPartyOutboundPermit(),
  observer: "unobserved" as const,
  ico: publicIco,
});

test("sends a bounded manual-redirect request through the authorized transport", async () => {
  const permit = grantThirdPartyOutboundPermit();
  let requests = 0;
  const url = new URL(filing.sourceUrl);
  const signal = AbortSignal.any([]);
  spyOn(outboundRequests, "bytes").mockImplementation(async (options) => {
    expect(options).toEqual({
      url,
      signal,
      timeout: { type: "headers", ms: HAPPY_PATH_TIMEOUT_MS },
      maxBytes: 4096,
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": "stella (https://stll.app)",
        "Accept-Encoding": "identity",
      },
    });
    return await Promise.resolve(
      Result.ok({
        body: new TextEncoder().encode("temporary redirect").buffer,
        status: 302,
        ok: false,
        headers: new Headers({ location: url.href }),
      }),
    );
  });
  const send = createSbirkaTransport({
    permit,
    observer: {
      onRequest: () => {
        requests += 1;
      },
      onError: () => expect.unreachable(),
    },
  });
  const response = await send(
    {
      url,
      kind: "detail",
      headers: { "Accept-Encoding": "identity" },
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      maxBytes: 4096,
    },
    signal,
  );
  expect(requests).toBe(1);
  const { status, headers, body } = response.unwrap();
  expect(status).toBe(302);
  expect(headers.get("location")).toBe(url.href);
  expect(new TextDecoder().decode(body)).toBe("temporary redirect");
});

test("coalesces overlapping lookups and refreshes the listing before the subject mapping", async () => {
  const subjectResponse = Promise.withResolvers<string>();
  const fetchedSubjects: string[] = [];
  const fetchedListings: string[] = [];
  let now = 0;
  const list = createSbirkaFilingsCache({
    now: () => now,
    createClient: () => ({
      findSubject: async (ico) => {
        fetchedSubjects.push(ico);
        return Result.ok(await subjectResponse.promise);
      },
      listFilings: async (subjectId) => {
        fetchedListings.push(subjectId);
        return Result.ok([filing]);
      },
    }),
  });
  const first = list(caller("user-a"));
  const second = list(caller("user-b"));
  subjectResponse.resolve(publicSubject);
  expect(await Promise.all([first, second])).toEqual([
    Result.ok([filing]),
    Result.ok([filing]),
  ]);
  expect(fetchedSubjects).toEqual([publicIco]);
  expect(fetchedListings).toEqual([publicSubject]);

  now = 899_999;
  expect(await list(caller("user-c"))).toEqual(Result.ok([filing]));
  expect(fetchedListings).toHaveLength(1);

  now = 900_000;
  expect(await list(caller("user-c"))).toEqual(Result.ok([filing]));
  expect(fetchedListings).toEqual([publicSubject, publicSubject]);
  expect(fetchedSubjects).toEqual([publicIco]);

  now = 3_600_000;
  expect(await list(caller("user-c"))).toEqual(Result.ok([filing]));
  expect(fetchedSubjects).toEqual([publicIco, publicIco]);
});

test("a caller joining another actor's listing gets its own budget's answer, not the other's refusal", async () => {
  const subjectResponse = Promise.withResolvers<undefined>();
  const askedBy: string[] = [];
  const list = createSbirkaFilingsCache({
    now: () => 0,
    createClient: ({ actor }) => ({
      findSubject: async () => {
        askedBy.push(actor.userId);
        if (actor.userId === "user-a") {
          await subjectResponse.promise;
          return Result.err(
            new SbirkaUpstreamUnavailableError({
              message: "The register request budget is busy.",
              retryAfterSeconds: 40,
            }),
          );
        }
        return Result.ok(publicSubject);
      },
      listFilings: async () => Result.ok([filing]),
    }),
  });
  const first = list(caller("user-a"));
  const second = list(caller("user-b"));
  subjectResponse.resolve(undefined);
  const [refused, answered] = await Promise.all([first, second]);
  expect(refused.isErr()).toBe(true);
  expect(answered).toEqual(Result.ok([filing]));
  expect(askedBy).toEqual(["user-a", "user-b"]);
});

test("retries a transient upstream refusal without asking for the same subject again", async () => {
  const refusal = Result.err(
    new SbirkaUpstreamUnavailableError({
      message: "Register unavailable",
      retryAfterSeconds: 30,
    }),
  );
  let lookups = 0;
  let listings = 0;
  const list = createSbirkaFilingsCache({
    now: () => 0,
    createClient: () => ({
      findSubject: async () => {
        lookups += 1;
        return Result.ok(publicSubject);
      },
      listFilings: async () => {
        listings += 1;
        return listings === 1 ? refusal : Result.ok([filing]);
      },
    }),
  });
  const input = caller("user-a");
  expect(await list(input)).toEqual(refusal);
  expect(await list(input)).toEqual(Result.ok([filing]));
  expect(lookups).toBe(1);
  expect(listings).toBe(2);
});
