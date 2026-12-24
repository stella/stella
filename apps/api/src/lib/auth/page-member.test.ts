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

/** An organization endpoint that reads no session of its own. */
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
          probe: createAuthEndpoint(
            "/organization/probe",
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

  const probe = async (page: Record<string, string>) => {
    const before = sessionReads;
    const response = await sendAuthRequest(
      auth,
      new Request(`${BASE_URL}/api/auth/organization/probe`, {
        headers: { cookie, ...page },
      }),
    );
    return { status: response.status, reads: sessionReads - before };
  };
  return { probe };
};

test("a request that names no member reads no session for the comparison", async () => {
  const { probe } = await createCountedAuth();
  expect(await probe({})).toEqual({ status: 200, reads: 0 });
});

test.each([PAGE_USER_HEADER, PAGE_ORGANIZATION_HEADER])(
  "a request that names another member by %s is read once and refused",
  async (header) => {
    const { probe } = await createCountedAuth();
    expect(await probe({ [header]: "another" })).toEqual({
      status: 412,
      reads: 1,
    });
  },
);
