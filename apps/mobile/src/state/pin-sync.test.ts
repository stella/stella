import { Result } from "better-result";
import { expect, test } from "bun:test";

import { NO_ANNOUNCED_FIELDS } from "@/test-support/request-fields";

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

const code = "10".repeat(32);
const groups = [{ name: "Čísla", pins: ["§ 12", "第二"] }];

test("only an active owner can open selected groups, and the request never carries the code", async () => {
  for (const scenario of [
    "open",
    "removed",
    "changed",
    "different",
    "empty",
    "failed",
    "extra",
  ]) {
    let active = true;
    const pins =
      scenario === "extra" ? [{ ...groups[0], source: "notes" }] : groups;
    const json = JSON.stringify(scenario === "empty" ? [] : pins);
    const calls: unknown[] = [];
    const outcome = await unlockPins({
      source: {
        session: () => (active ? session : undefined),
        accessToken: async () => await Promise.resolve(Result.ok("token")),
        invalidate: () => {
          active = false;
        },
        requestFields: NO_ANNOUNCED_FIELDS,
      },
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
                    key: code,
                    ciphertext: "YQ==",
                  },
          }),
        );
      },
      decrypt: async ({ code: key, additionalData }) => {
        expect(key).toBe(code);
        calls.push(additionalData);
        active = scenario !== "changed";
        return await Promise.resolve(scenario === "failed" ? null : json);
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
      expect(calls).toEqual([requested, '["stella-pins-v2","member","firm"]']);
    }
    expect(outcome).toEqual(
      scenario === "open"
        ? { type: "open", groups }
        : { type: scenario === "removed" ? "unavailable" : "failed" },
    );
  }
});
