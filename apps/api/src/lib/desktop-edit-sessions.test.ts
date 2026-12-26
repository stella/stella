import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { createSafeId } from "@/api/lib/branded-types";
import {
  createDesktopEditHandoffToken,
  DESKTOP_EDIT_HANDOFF_TTL_MS,
  DESKTOP_EDIT_SESSION_LIVENESS_REFRESH_INTERVAL_MS,
  hashDesktopEditHandoffToken,
  hashDesktopEditSessionToken,
  matchCheckpointToken,
  nextDesktopEditSessionToken,
  SESSION_TOKEN_TTL_MS,
} from "@/api/lib/desktop-edit-sessions";

describe("desktop edit handoff tokens", () => {
  test("uses a short-lived opaque token that can be stored as a hash", () => {
    const token = createDesktopEditHandoffToken({ userId: null });

    expect(token).toMatch(/^[0-9a-f]{64}$/u);
    expect(hashDesktopEditHandoffToken(token)).toMatch(/^[0-9a-f]{64}$/u);
    expect(hashDesktopEditHandoffToken(token)).toBe(
      hashDesktopEditHandoffToken(token),
    );
    expect(hashDesktopEditHandoffToken(token)).not.toBe(token);
  });

  test("keeps browser-to-desktop handoffs short-lived", () => {
    expect(DESKTOP_EDIT_HANDOFF_TTL_MS).toBeLessThanOrEqual(2 * 60 * 1000);
  });
});

describe("desktop edit session liveness", () => {
  test("leaves retry margin before session token expiry", () => {
    expect(
      DESKTOP_EDIT_SESSION_LIVENESS_REFRESH_INTERVAL_MS,
    ).toBeLessThanOrEqual(SESSION_TOKEN_TTL_MS / 4);
  });
});

describe("the token a checkpoint hands out", () => {
  const request = () => ({
    sessionId: createSafeId<"desktopEditSession">(),
    userId: "user-1",
    sessionToken: "a".repeat(64),
    contentSha256Hex: "b".repeat(64),
  });

  test("changes with every part of the request that earned it", () => {
    const asked = request();
    const token = nextDesktopEditSessionToken(asked);
    expect(token).toMatch(/^[0-9a-f]{64}$/u);
    expect(nextDesktopEditSessionToken({ ...asked })).toBe(token);
    for (const changed of [
      { sessionId: createSafeId<"desktopEditSession">() },
      { userId: "user-2" },
      { sessionToken: "c".repeat(64) },
      { contentSha256Hex: "d".repeat(64) },
    ]) {
      expect(nextDesktopEditSessionToken({ ...asked, ...changed })).not.toBe(
        token,
      );
    }
  });

  test("text moved between neighbouring parts never gives the same token", async () => {
    const { sessionId } = request();
    await assertProperty(
      "text moved between neighbouring parts never gives the same token",
      fc.property(
        fc.string({ minLength: 2, maxLength: 40 }),
        fc.nat(),
        fc.nat(),
        (text, left, right) => {
          const split = (at: number) => ({
            sessionId,
            userId: text.slice(0, at % text.length),
            sessionToken: text.slice(at % text.length),
            contentSha256Hex: "b".repeat(64),
          });
          expect(
            nextDesktopEditSessionToken(split(left)) ===
              nextDesktopEditSessionToken(split(right)),
          ).toBe(left % text.length === right % text.length);
        },
      ),
    );
  });

  test("is recognized only as the last stored checkpoint sent again", () => {
    const asked = request();
    const token = nextDesktopEditSessionToken(asked);
    const session = {
      id: asked.sessionId,
      createdBy: asked.userId,
      checkpointSha256Hex: asked.contentSha256Hex,
      sessionTokenHash: hashDesktopEditSessionToken(token),
    };
    expect(matchCheckpointToken(session, asked)).toEqual({
      type: "replay",
      rotatedSessionToken: token,
    });
    expect(
      matchCheckpointToken(session, { ...asked, sessionToken: token }),
    ).toEqual({ type: "current" });
    for (const moved of [
      { createdBy: "user-2" },
      { checkpointSha256Hex: null },
      { checkpointSha256Hex: "d".repeat(64) },
      { sessionTokenHash: hashDesktopEditSessionToken("e".repeat(64)) },
    ]) {
      expect(matchCheckpointToken({ ...session, ...moved }, asked)).toEqual({
        type: "mismatch",
      });
    }
  });
});
