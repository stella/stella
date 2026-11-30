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

  test("mounts only the allowed endpoints", () => {
    expect(Object.keys(createSsoSignInPlugin().endpoints).toSorted()).toEqual([
      "acsEndpoint",
      "callbackSSO",
      "signInSSO",
      "spMetadata",
    ]);
  });
});
