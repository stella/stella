import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "require-oauth-grant-admission";
describe.serial(RULE, () => {
  test.each([
    'import { oauthProviderResourceClient as raw } from "@better-auth/oauth-provider/resource-client"; raw();',
    'import * as raw from "@better-auth/oauth-provider/resource-client"; raw.oauthProviderResourceClient();',
    'const raw = await import("@better-auth/oauth-provider/resource-client"); raw.oauthProviderResourceClient();',
    'export * from "@better-auth/oauth-provider/resource-client";',
    'import { getVerifyBearerToken } from "@/api/lib/auth/oauth-token-verification"; getVerifyBearerToken(issuer)(token, options);',
    'import * as verification from "@/api/lib/auth/oauth-token-verification"; verification.getVerifyBearerToken(issuer);',
    'import { jwtVerify as verify } from "jose"; verify(token, key);',
    'import * as jose from "jose"; jose.jwtVerify(token, key);',
  ])("requires the admission owner: %s", async (source) => {
    expect(await lintSingleRule(RULE, source)).toEqual([1]);
  });
  test("accepts verifier acquisition within the admission owner", async () => {
    expect(
      await lintSingleRule(
        RULE,
        'import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";',
        { sourcePath: "apps/api/src/lib/auth/oauth-token-verification.ts" },
      ),
    ).toEqual([]);
  });
  test.each([
    "apps/api/src/lib/auth/oauth-grant-admission.ts",
    "apps/api/src/mcp/auth.ts",
  ])(
    "keeps raw verifier acquisition outside the admission owner: %s",
    async (sourcePath) => {
      expect(
        await lintSingleRule(
          RULE,
          'import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";',
          { sourcePath },
        ),
      ).toEqual([1]);
    },
  );
  test("preserves identity assertion verification at its existing owner", async () => {
    expect(
      await lintSingleRule(
        RULE,
        'import { jwtVerify } from "jose"; jwtVerify(assertion, key);',
        { sourcePath: "apps/api/src/agent-auth/id-jag.ts" },
      ),
    ).toEqual([]);
  });
  test("accepts the admitted verifier at resource boundaries", async () => {
    expect(
      await lintSingleRule(
        RULE,
        'import { verifyOAuthToken } from "@/api/lib/auth/oauth-token-verification"; verifyOAuthToken(token, options);',
      ),
    ).toEqual([]);
  });
});
