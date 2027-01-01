import { Result } from "better-result";
import { expect, test } from "bun:test";

import {
  cleanUpDictation,
  readMatterVocabulary,
  transcribeWithinClass,
} from "@/state/dictation";

import type { Fetch } from "./http";
import { withinOrganization } from "./organization-source";
import type { AccessTokenSource, StoredSession } from "./session";

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId: "client-1",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const tokenFor = (claims: object) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.`;

const sourceOf = (
  tokens: readonly string[],
  organizationId?: string,
): AccessTokenSource => {
  const left = [...tokens];
  return {
    session: () => ({ ...SESSION, organizationId }),
    accessToken: async () =>
      await Promise.resolve(Result.ok(left.shift() ?? "")),
    invalidate: () => undefined,
    requestFields: {
      takes: () => false,
      lacks: () => false,
      read: async () => await Promise.resolve(),
    },
  };
};

const IN_A = tokenFor({ sub: "user-1", org_id: "org-a" });
const IN_B = tokenFor({ sub: "user-1", org_id: "org-b" });

test.each([
  { what: "the same", token: IN_A, bound: "org-a", stored: "org-a", ok: true },
  { what: "another", token: IN_B, bound: "org-a", stored: "org-a", ok: false },
  {
    what: "the session's, recorded in another",
    token: IN_B,
    bound: "org-a",
    stored: "org-b",
    ok: false,
  },
  {
    what: "none once one was known",
    token: tokenFor({ sub: "user-1" }),
    bound: null,
    stored: "org-a",
    ok: false,
  },
  {
    what: "another person's",
    token: tokenFor({ sub: "user-2", org_id: "org-a" }),
    bound: "org-a",
    stored: "org-a",
    ok: false,
  },
  {
    what: "the first to be named",
    token: IN_A,
    bound: null,
    stored: undefined,
    ok: true,
  },
  {
    what: "none, and none known",
    token: "opaque",
    bound: null,
    stored: undefined,
    ok: true,
  },
])(
  "a token for $what organization is used: $ok",
  async ({ bound, ok, stored, token }) => {
    const source = withinOrganization(sourceOf([token], stored), bound);
    const result = await source.accessToken();
    expect(result.isOk()).toBe(ok);
    if (result.isErr()) {
      expect(result.error).toMatchObject({ otherOrganization: true });
    }
  },
);

test("each request is checked, not only the first", async () => {
  const source = withinOrganization(sourceOf([IN_A, IN_B], "org-a"), "org-a");
  expect((await source.accessToken()).isOk()).toBe(true);
  expect((await source.accessToken()).isOk()).toBe(false);
});

test("neither names, audio nor text go out once another one is answered for", async () => {
  const sent: string[] = [];
  const fetch: Fetch = async (input) => {
    sent.push(String(input));
    return await Promise.resolve(new Response(null, { status: 500 }));
  };
  const source = () => sourceOf([IN_B], "org-a");
  const results = [
    await readMatterVocabulary({ fetch, source: source(), matterId: "m" }),
    await transcribeWithinClass({
      fetch,
      source: source(),
      audio: new File(["synthetic"], "0.m4a", { type: "audio/mp4" }),
      choice: {
        modelId: undefined,
        modelClass: null,
        matterId: undefined,
        vocabulary: [],
      },
    }),
    await cleanUpDictation({
      fetch,
      source: source(),
      transcript: "synthetic",
      locale: "en",
      style: "polished",
      translateTo: null,
    }),
  ];
  expect(results.every((result) => result.isErr())).toBe(true);
  expect(sent).toEqual([]);
});
