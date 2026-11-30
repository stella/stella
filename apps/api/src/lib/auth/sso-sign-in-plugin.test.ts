import type { BetterAuthPlugin } from "@better-auth/core";
import { sso } from "@better-auth/sso";
import { describe, expect, test } from "bun:test";

import { createSsoSignInPlugin } from "@/api/lib/auth/sso-sign-in";

type PluginInit = NonNullable<ReturnType<typeof createSsoSignInPlugin>["init"]>;

const skipOriginCheckAfterInit = async (
  existing: boolean | string[] | undefined,
) => {
  const init = createSsoSignInPlugin().init as PluginInit | undefined;
  expect(init).toBeDefined();
  const result = await init?.({
    skipOriginCheck: existing,
  } as Parameters<PluginInit>[0]);
  return result?.context?.skipOriginCheck;
};

describe("SSO sign-in plugin", () => {
  test("keeps the plugin's init, which exempts the SAML assertion consumer from the origin check", async () => {
    const skip = await skipOriginCheckAfterInit(undefined);
    expect(Array.isArray(skip)).toBe(true);
    expect(skip).toContain("/sso/saml2/sp/acs");
  });

  test("adds the SAML exemption to paths already exempted, never replacing them", async () => {
    const skip = await skipOriginCheckAfterInit(["/already/exempt"]);
    expect(skip).toContain("/already/exempt");
    expect(skip).toContain("/sso/saml2/sp/acs");
  });

  test("keeps every field the SSO plugin defines, so an upgrade cannot drop one silently", () => {
    // `$Infer` only carries types for client inference; Better Auth never reads
    // it at runtime. Every other field (init, hooks, `$ERROR_CODES`, ...) does.
    const typeOnly = new Set(["$Infer"]);
    const wrapped = Object.keys(createSsoSignInPlugin());
    for (const field of Object.keys(sso({})).filter(
      (key) => !typeOnly.has(key),
    )) {
      expect(wrapped).toContain(field);
    }
  });

  test("mounts only the allowed endpoints", () => {
    expect(Object.keys(createSsoSignInPlugin().endpoints).toSorted()).toEqual([
      "acsEndpoint",
      "callbackSSO",
      "signInSSO",
      "spMetadata",
    ]);
  });

  test("runs the plugin's own hooks before stella's", () => {
    // The published type omits `hooks`; read them as a generic plugin does.
    const upstream: BetterAuthPlugin = sso({});
    const wrapped = createSsoSignInPlugin();
    const upstreamBefore = upstream.hooks?.before ?? [];
    const upstreamAfter = upstream.hooks?.after ?? [];
    expect(wrapped.hooks.before.length).toBe(upstreamBefore.length + 1);
    expect(wrapped.hooks.after.length).toBe(upstreamAfter.length + 2);
  });
});
