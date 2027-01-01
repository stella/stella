import { describe, expect, test } from "bun:test";

import { signOutTelling } from "./sign-out";

type Options = Parameters<typeof signOutTelling<string>>[0];

type Phone = Pick<Options, "kept" | "quickDictation">;

const leaves = async (state: Phone, agrees: boolean) => {
  const asked: unknown[] = [];
  const outcome = await signOutTelling({
    ...state,
    asks: async (count) => {
      asked.push(count);
      return agrees;
    },
    signOut: async (told) => `signed out, ${told}`,
  });
  return { asked, outcome };
};

describe("signing out", () => {
  test("with no dictation on the phone asks nothing", async () => {
    expect(
      await leaves(
        { kept: async () => 0, quickDictation: async () => "idle" },
        false,
      ),
    ).toEqual({ asked: [], outcome: "signed out, none" });
  });

  test("with kept dictations goes on only once the person agreed", async () => {
    const state: Phone = {
      kept: async () => 2,
      quickDictation: async () => "idle",
    };
    expect(await leaves(state, false)).toEqual({
      asked: [2],
      outcome: undefined,
    });
    expect(await leaves(state, true)).toEqual({
      asked: [2],
      outcome: "signed out, agreed",
    });
  });

  test("one from outside the app counts while it records or waits", async () => {
    for (const phase of ["recording", "finished"] as const) {
      const state: Phone = {
        kept: async () => 1,
        quickDictation: async () => phase,
      };
      expect(await leaves(state, false)).toEqual({
        asked: [2],
        outcome: undefined,
      });
    }
  });

  test("asks when the phone could not say what it holds", async () => {
    const unread: Phone[] = [
      { kept: async () => "unknown", quickDictation: async () => "idle" },
      {
        kept: async () => 0,
        quickDictation: async () =>
          await Promise.reject(new TypeError("synthetic")),
      },
    ];
    for (const state of unread) {
      expect(await leaves(state, false)).toEqual({
        asked: ["unknown"],
        outcome: undefined,
      });
    }
  });
});
