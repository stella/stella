import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { signOutTelling } from "./sign-out";

type Options = Parameters<typeof signOutTelling<string>>[0];

type Phone = Pick<Options, "kept" | "quickDictation">;

const released = async () => await Promise.resolve();

const leaves = async (state: Phone, agrees: boolean) => {
  const asked: unknown[] = [];
  const outcome = await signOutTelling({
    ...state,
    releaseQuickDictation: released,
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

  test.each([
    { how: "signed out", agrees: true, signsOut: async () => "signed out" },
    { how: "stayed", agrees: false, signsOut: async () => "signed out" },
    {
      how: "could not",
      agrees: true,
      signsOut: async () => await Promise.reject(new TypeError("synthetic")),
    },
  ])(
    "no recording starts outside the app from before the count until the person $how",
    async ({ agrees, how, signsOut }) => {
      const order: string[] = [];
      const files = Promise.withResolvers<number>();
      const leaving = signOutTelling({
        asks: async () => {
          order.push("asked");
          return agrees;
        },
        kept: async () => {
          order.push("counting");
          return await files.promise;
        },
        quickDictation: async () => {
          order.push("held");
          return "idle";
        },
        releaseQuickDictation: async () => {
          order.push("released");
        },
        signOut: async () => {
          order.push("signing out");
          return await signsOut();
        },
      });
      files.resolve(1);
      const outcome = await Result.tryPromise(async () => await leaving);
      expect(outcome.isOk()).toBe(how !== "could not");
      expect(order).toEqual([
        "held",
        "counting",
        "asked",
        ...(agrees ? ["signing out"] : []),
        "released",
      ]);
    },
  );

  test("with two under way, as from Settings and the lock screen, holds until the last ends", async () => {
    let holds = false;
    const first = Promise.withResolvers<boolean>();
    const phone = {
      kept: async () => 1,
      quickDictation: async () => {
        holds = true;
        return "idle" as const;
      },
      releaseQuickDictation: async () => {
        holds = false;
      },
      signOut: async () => "signed out",
    };
    const waiting = signOutTelling({
      ...phone,
      asks: async () => await first.promise,
    });
    await signOutTelling({ ...phone, asks: async () => false });
    expect(holds).toBe(true);
    first.resolve(false);
    await waiting;
    expect(holds).toBe(false);
  });

  test("one that went through stays so when recordings cannot be let in again", async () => {
    expect(
      await signOutTelling({
        asks: async () => true,
        kept: async () => 0,
        quickDictation: async () => "idle",
        releaseQuickDictation: async () =>
          await Promise.reject(new TypeError("synthetic")),
        signOut: async () => "signed out",
      }),
    ).toBe("signed out");
  });
});
