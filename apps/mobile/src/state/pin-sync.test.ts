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
    "sync",
    "noText",
    "removed",
    "changed",
    "different",
    "empty",
    "failed",
    "extra",
  ]) {
    let active = true;
    const emptyGroup = {
      syncId: "c2d07245-031c-4f91-a022-f7f1725306ee",
      name: "Images",
      pins: [],
    };
    const fixtures = new Map<string, unknown>([
      ["empty", []],
      ["extra", [{ ...groups[0], source: "notes" }]],
      ["noText", [emptyGroup]],
      [
        "sync",
        [
          { ...groups[0], syncId: "9b4269bc-bff0-4041-8123-a433ac79f976" },
          emptyGroup,
        ],
      ],
    ]);
    const json = JSON.stringify(fixtures.get(scenario) ?? groups);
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
      scenario === "open" || scenario === "sync"
        ? { type: "open", groups }
        : {
            type:
              scenario === "removed" || scenario === "noText"
                ? "unavailable"
                : "failed",
          },
    );
  }
});
