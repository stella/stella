import type { BetterAuthPlugin } from "@better-auth/core";
import { sso } from "@better-auth/sso";
import { describe, expect, test } from "bun:test";

import { createSsoSignInPlugin } from "@/api/lib/auth/sso-sign-in";

describe("SSO sign-in plugin", () => {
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
    const sourceOf = (hooks: readonly { matcher: unknown }[]) =>
      hooks.map((hook) => String(hook.matcher));
    // The plugin's hooks come first, unchanged and in order.
    expect(
      sourceOf(wrapped.hooks.before.slice(0, upstreamBefore.length)),
    ).toEqual(sourceOf(upstreamBefore));
    expect(
      sourceOf(wrapped.hooks.after.slice(0, upstreamAfter.length)),
    ).toEqual(sourceOf(upstreamAfter));
    // stella adds its own after them: the provider-id gate and the
    // assertion-consumer routing before; nonce binding, the provider-started
    // sign-in restart and error scrubbing after.
    expect(wrapped.hooks.before.length).toBe(upstreamBefore.length + 2);
    expect(wrapped.hooks.after.length).toBe(upstreamAfter.length + 3);
  });
});
