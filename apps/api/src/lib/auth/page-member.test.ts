import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { Result } from "better-result";
import { expect, test } from "bun:test";

import {
  PAGE_ORGANIZATION_HEADER,
  PAGE_USER_HEADER,
} from "@stll/api-contract/page-member";

import { requirePageMember } from "@/api/lib/auth/page-member";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";

// `page-member.db.test.ts` holds the refusals; this counts the session reads.

const BASE_URL = "http://localhost:3001";

/** One endpoint of each comparison; none reads a session of its own. */
const PROBES = {
  "an organization": "/organization/probe",
  "a consent": "/oauth2/consent",
  "the account": "/update-session",
} as const;

const createCountedAuth = async () => {
  let sessionReads = 0;
  const stored = memoryAdapter({
    user: [],
    session: [],
    account: [],
    verification: [],
  });
  const auth = betterAuth({
    baseURL: BASE_URL,
    secret: "test-secret-that-is-long-enough-for-better-auth",
    emailAndPassword: { enabled: true },
    database: (options) => {
      const adapter = stored(options);
      return {
        ...adapter,
        findOne: async <T>(query: Parameters<typeof adapter.findOne>[0]) => {
          if (query.model === "session") {
            sessionReads += 1;
          }
          return await adapter.findOne<T>(query);
        },
      };
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const checked = await requirePageMember(ctx);
        if (Result.isError(checked)) {
          throw checked.error;
        }
      }),
    },
    plugins: [
      {
        id: "page-member-reads",
        endpoints: {
          organizationProbe: createAuthEndpoint(
            PROBES["an organization"],
            { method: "GET" },
            async (ctx) => await ctx.json({ served: true }),
          ),
          consentProbe: createAuthEndpoint(
            PROBES["a consent"],
            { method: "GET" },
            async (ctx) => await ctx.json({ served: true }),
          ),
          accountProbe: createAuthEndpoint(
            PROBES["the account"],
            { method: "GET" },
            async (ctx) => await ctx.json({ served: true }),
          ),
        },
      },
    ],
  });
  const signedUp = await sendAuthRequest(
    auth,
    new Request(`${BASE_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL },
      body: JSON.stringify({
        email: "page@example.test",
        name: "Page",
        password: "a-long-test-password",
      }),
    }),
  );
  expect(signedUp.status).toBe(200);
  const cookie = signedUp.headers
    .getSetCookie()
    .map((value) => value.split(";", 1).at(0))
    .join("; ");

  const probe = async (
    path: (typeof PROBES)[keyof typeof PROBES],
    page: Record<string, string>,
  ) => {
    const before = sessionReads;
    const response = await sendAuthRequest(
      auth,
      new Request(`${BASE_URL}/api/auth${path}`, {
        headers: { cookie, ...page },
      }),
    );
    return { status: response.status, reads: sessionReads - before };
  };
  return { probe };
};

test.each(Object.entries(PROBES))(
  "a request on %s that names no member reads no session for the comparison",
  async (_, path) => {
    const { probe } = await createCountedAuth();
    expect(await probe(path, {})).toEqual({ status: 200, reads: 0 });
  },
);

test.each([
  { path: PROBES["an organization"], header: PAGE_USER_HEADER },
  { path: PROBES["an organization"], header: PAGE_ORGANIZATION_HEADER },
  { path: PROBES["a consent"], header: PAGE_USER_HEADER },
  { path: PROBES["a consent"], header: PAGE_ORGANIZATION_HEADER },
  { path: PROBES["the account"], header: PAGE_USER_HEADER },
])(
  "$path is read once and refused when $header names another member",
  async ({ path, header }) => {
    const { probe } = await createCountedAuth();
    expect(await probe(path, { [header]: "another" })).toEqual({
      status: 412,
      reads: 1,
    });
  },
);
