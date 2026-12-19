import { Result } from "better-result";
import { expect, test } from "bun:test";

import { unlockPins } from "./pin-sync";

const session = {
  signInId: "sign-in",
  serverUrl: "https://example.test",
  issuer: "https://example.test/api/auth",
  resource: "https://example.test/v1",
  tokenEndpoint: "https://example.test/token",
  clientId: "phone",
  refreshToken: "refresh",
  userId: "member",
};

const code = "10".repeat(16);
const groups = [{ name: "Čísla", pins: ["§ 12", "第二"] }];

test("only an active owner can open selected groups, and the request never carries the code", async () => {
  for (const scenario of [
    "open",
    "removed",
    "changed",
    "different",
    "empty",
    "extra",
  ]) {
    let active = true;
    const pins =
      scenario === "extra" ? [{ ...groups[0], source: "notes" }] : groups;
    const bytes = new TextEncoder().encode(
      JSON.stringify(scenario === "empty" ? [] : pins),
    );
    const calls: unknown[] = [];
    const outcome = await unlockPins({
      source: {
        session: () => (active ? session : undefined),
        accessToken: async () => await Promise.resolve(Result.ok("token")),
        invalidate: () => {
          active = false;
        },
      },
      code,
      fetch: async (url, init) => {
        calls.push([url, init?.method, init?.body]);
        return await Promise.resolve(
          Response.json({
            envelope:
              scenario === "removed"
                ? null
                : {
                    userId: scenario === "different" ? "peer" : session.userId,
                    organizationId: "firm",
                    ciphertext: "YQ==",
                  },
          }),
        );
      },
      decrypt: async ({ additionalData }) => {
        calls.push(new TextDecoder().decode(additionalData));
        active = scenario !== "changed";
        return await Promise.resolve(bytes);
      },
    });
    const requested = [
      "https://example.test/v1/desktop/pin-sync",
      "GET",
      undefined,
    ];
    if (scenario === "removed" || scenario === "different") {
      expect(calls).toEqual([requested]);
    } else {
      expect(calls).toEqual([requested, '["stella-pins-v1","member","firm"]']);
      expect(bytes.every((byte) => byte === 0)).toBe(true);
    }
    expect(outcome).toEqual(
      scenario === "open"
        ? { type: "open", groups }
        : { type: scenario === "removed" ? "unavailable" : "failed" },
    );
  }
});
