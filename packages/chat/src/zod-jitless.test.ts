import { expect, test } from "bun:test";

// Import the jitless guard before any zod schema module so `new Function` is
// never probed under a strict Content-Security-Policy.
import { runZodWithoutEval } from "./zod-jitless";

test("AG-UI InterruptSchema and zod object schemas parse without evaluating strings", async () => {
  const original = globalThis.Function;
  const evaluated: unknown[][] = [];
  globalThis.Function = new Proxy(original, {
    apply: (target, thisArgument, argumentsList: unknown[]) => {
      evaluated.push(argumentsList);
      const result: unknown = Reflect.apply(
        target,
        thisArgument,
        argumentsList,
      );
      return result;
    },
    construct: (target, argumentsList: unknown[]) => {
      evaluated.push(argumentsList);
      const instance: object = Reflect.construct(target, argumentsList);
      return instance;
    },
  });
  try {
    runZodWithoutEval();
    const { InterruptSchema } = await import("@ag-ui/core/schemas");
    expect(
      InterruptSchema.safeParse({
        id: "int-1",
        reason: "approval",
        payload: { ok: true },
      }).success,
    ).toBe(true);
    expect(InterruptSchema.safeParse({ id: 123 }).success).toBe(false);
  } finally {
    globalThis.Function = original;
  }
  expect(evaluated).toEqual([]);
});
