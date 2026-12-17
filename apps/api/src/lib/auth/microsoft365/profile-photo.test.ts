import { Result } from "better-result";
import { expect, test } from "bun:test";

import { grantsProfileRead } from "@/api/lib/auth/microsoft365/capabilities";
import { readProfilePhoto } from "@/api/lib/auth/microsoft365/profile-photo";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";

const options = {
  accessToken: "fixture-token",
  permit: grantThirdPartyOutboundPermit(),
};

test("only delegated profile read grants enable photo import", () => {
  for (const grant of ["User.Read", "https://graph.microsoft.com/user.read"]) {
    expect(grantsProfileRead(`openid,${grant},email`)).toBe(true);
    expect(grantsProfileRead(`openid ${grant} profile`)).toBe(true);
  }
  for (const scope of [
    "",
    "profile",
    "User.Read.All",
    "https://example.test/User.Read",
  ]) {
    expect(grantsProfileRead(scope)).toBe(false);
  }
});

test("photo import uses the current Graph identity and bounds the response", async () => {
  const result = await readProfilePhoto({
    ...options,
    fetchBytes: async (request) => {
      expect(request.url.toString()).toBe(
        "https://graph.microsoft.com/v1.0/me/photos/48x48/$value",
      );
      expect(request.headers).toMatchObject({
        Authorization: "Bearer fixture-token",
      });
      expect(request.redirect).toBe("error");
      expect(request.maxBytes).toBe(32_768);
      expect(request.timeoutMs).toBe(1500);
      return Result.ok({
        headers: new Headers({ "content-type": "image/jpeg" }),
        status: 200,
        ok: true,
        body: new Uint8Array([255, 216, 255, 217]).buffer,
      });
    },
  });
  expect(result).toEqual({
    type: "photo",
    image: "data:image/jpeg;base64,/9j/2Q==",
  });
});

test("absent photos, unexpected bytes and transport failures leave initials intact", async () => {
  for (const status of [404, 403, 429, 500, 200]) {
    const result = await readProfilePhoto({
      ...options,
      fetchBytes: async () =>
        Result.ok({
          headers: new Headers({ "content-type": "image/jpeg" }),
          status,
          ok: status === 200,
          body: new TextEncoder().encode("<html>").buffer,
        }),
    });
    expect(result.type).toBe(status === 404 ? "absent" : "unavailable");
  }
  const timedOut = await readProfilePhoto({
    ...options,
    fetchBytes: async () =>
      Result.err(new SafeOutboundFetchError({ message: "timeout" })),
  });
  expect(timedOut.type).toBe("unavailable");
});
