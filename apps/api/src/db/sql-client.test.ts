import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  createDatabase,
  int8ToBigInt,
  int8ToSafeNumber,
  SqlClientCodecError,
  withInt8Decoders,
} from "@/api/db/sql-client";
import { withGatedTestClients } from "@/api/tests/gated-test-database";

describe("Bun SQL JSON binder", () => {
  const url = "postgres://postgres@127.0.0.1:1/codec_fixture";

  test.each(["missing", "throwing"] as const)(
    "rejects a %s binder before sending SQL",
    async (binder) => {
      await withGatedTestClients(url, async ({ openClient }) => {
        const native = openClient().sql;
        const failure = new Error("JSON binding failed");
        let requests = 0;
        const client = new Proxy(native, {
          get: (target, key, receiver): unknown => {
            if (key === "json") {
              return binder === "missing"
                ? undefined
                : () => {
                    throw failure;
                  };
            }
            if (key === "begin" || key === "reserve" || key === "unsafe") {
              return () => {
                requests += 1;
                throw new Error("Unexpected SQL dispatch");
              };
            }
            return Reflect.get(target, key, receiver);
          },
        });
        const result = Result.try({
          try: () => createDatabase({ client }),
          catch: (error) => error,
        });
        expect(result).toEqual(
          expect.objectContaining({
            status: "error",
            error: expect.objectContaining({
              field: "json",
              message: expect.stringContaining("createSqlClient"),
              cause: binder === "throwing" ? failure : undefined,
            }),
          }),
        );
        if (result.isErr()) {
          expect(result.error).toBeInstanceOf(SqlClientCodecError);
        }
        expect(requests).toBe(0);
      });
    },
  );

  test("accepts a native client from createSqlClient", async () => {
    await withGatedTestClients(url, async ({ openClient }) => {
      const { db, sql } = openClient();
      expect(db.$client).toBe(sql);
    });
  });
});

describe("int8 codecs", () => {
  test("mode number decodes safe integers and refuses anything else", () => {
    expect(int8ToSafeNumber(42n)).toBe(42);
    expect(int8ToSafeNumber("-7")).toBe(-7);
    expect(int8ToSafeNumber(9_007_199_254_740_991n)).toBe(
      9_007_199_254_740_991,
    );
    for (const value of [
      9_007_199_254_740_993n,
      "9007199254740993",
      "1.5",
      "x",
      null,
    ]) {
      expect(() => int8ToSafeNumber(value), String(value)).toThrow(
        /not a safe integer/u,
      );
    }
  });

  test("mode bigint decodes to BigInt, never a lexical string", () => {
    expect(int8ToBigInt(9_007_199_254_740_993n)).toBe(9_007_199_254_740_993n);
    expect(int8ToBigInt("10")).toBe(10n);
    expect(int8ToBigInt("10") > int8ToBigInt("9")).toBe(true);
    expect(() => int8ToBigInt("1e3")).toThrow(/not an integer/u);
  });

  test("every int8 mode has a decoder", () => {
    const codecs = withInt8Decoders({});
    expect(codecs.bigint?.normalize).toBe(int8ToBigInt);
    expect(codecs.bigserial?.normalize).toBe(int8ToBigInt);
    expect(codecs["bigint:number"]?.normalize).toBe(int8ToSafeNumber);
    expect(codecs["bigserial:number"]?.normalize).toBe(int8ToSafeNumber);
  });
});
