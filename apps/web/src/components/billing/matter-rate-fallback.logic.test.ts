import { describe, expect, test } from "bun:test";

import { matterRateFallback } from "./matter-rate-fallback.logic";

const card = (name: string, isDefault: boolean) => ({ name, isDefault });

describe("matterRateFallback", () => {
  test("names the client's default card before the team's", () => {
    expect(
      matterRateFallback({
        clientCards: [card("Hlavní klient 2026", false), card("Smluvní", true)],
        teamCards: [card("Standard", true)],
      }),
    ).toEqual({
      type: "client-and-team",
      clientCard: "Smluvní",
      teamCard: "Standard",
    });
  });

  test("a client card that is not the default prices nothing", () => {
    expect(
      matterRateFallback({
        clientCards: [card("Smluvní", false)],
        teamCards: [card("Standard", true)],
      }),
    ).toEqual({ type: "team", teamCard: "Standard" });
  });

  test("a matter without a client falls to the team's default card", () => {
    expect(
      matterRateFallback({
        clientCards: null,
        teamCards: [card("Standard", true)],
      }),
    ).toEqual({ type: "team", teamCard: "Standard" });
  });

  test("the client's card alone when the team has none", () => {
    expect(
      matterRateFallback({
        clientCards: [card("Smluvní", true)],
        teamCards: [],
      }),
    ).toEqual({ type: "client", clientCard: "Smluvní" });
  });

  test("no default card anywhere leaves the matter unpriced", () => {
    expect(
      matterRateFallback({ clientCards: [], teamCards: [card("Old", false)] }),
    ).toEqual({ type: "none" });
  });
});
