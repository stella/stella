import { describe, expect, test } from "bun:test";

import { sendingGap } from "./-correspondence-detail.logic";

const RECEIVED = "2026-11-02T09:00:40.000Z";

describe("sendingGap", () => {
  test.each([
    { gap: "same", sentAt: null },
    { gap: "same", sentAt: "2026-11-02T09:00:05.000Z" },
    { gap: "near", sentAt: "2026-11-02T08:59:58.000Z" },
    { gap: "near", sentAt: "2026-11-02T09:30:00.000Z" },
    { gap: "near", sentAt: "2026-11-02T08:01:00.000Z" },
    { gap: "apart", sentAt: "2026-11-02T08:00:59.000Z" },
    { gap: "apart", sentAt: "2026-10-30T16:20:00.000Z" },
  ] as const)("$sentAt is $gap", ({ gap, sentAt }) => {
    expect(sendingGap({ receivedAt: RECEIVED, sentAt })).toBe(gap);
  });
});
