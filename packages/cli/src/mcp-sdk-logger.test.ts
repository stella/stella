import { describe, expect, test } from "bun:test";

import { createMcpSdkLogger } from "./mcp-sdk-logger.js";

describe("MCP SDK logger", () => {
  test("writes one prefixed stderr line per warning", () => {
    const lines: string[] = [];
    const logger = createMcpSdkLogger({
      write: (text) => {
        lines.push(text);
      },
    });

    logger.warn?.("[mcp-sdk] note", new Error("cause"), { code: 1 });

    expect(lines).toEqual(['stella: [mcp-sdk] note cause {"code":1}\n']);
  });

  test("drops debug notes", () => {
    const lines: string[] = [];
    const logger = createMcpSdkLogger({
      write: (text) => {
        lines.push(text);
      },
    });

    expect(logger.debug).toBeUndefined();
    expect(lines).toEqual([]);
  });

  test("still writes a value with no string form", () => {
    const lines: string[] = [];
    const logger = createMcpSdkLogger({
      write: (text) => {
        lines.push(text);
      },
    });
    const bare: { self?: unknown } = Object.create(null);
    bare.self = bare;

    logger.warn?.("[mcp-sdk] value", bare, 1n);

    expect(lines).toEqual(["stella: [mcp-sdk] value [object Object] 1\n"]);
  });

  test("still writes a value whose every reading throws", () => {
    const lines: string[] = [];
    const logger = createMcpSdkLogger({
      write: (text) => {
        lines.push(text);
      },
    });
    // Thrown values with no string form of their own, so nothing that
    // describes a failure can name them either.
    const hostile = {
      toJSON: () => {
        throw Object.create(null);
      },
      toString: () => {
        throw Object.create(null);
      },
      get [Symbol.toStringTag]() {
        throw Object.create(null);
      },
    };
    const printable = {
      toJSON: () => undefined,
      toString: () => "printable",
      get [Symbol.toStringTag]() {
        throw new Error("never read");
      },
    };

    logger.warn?.("[mcp-sdk] values", hostile, printable);

    expect(lines).toEqual(["stella: [mcp-sdk] values [object] printable\n"]);
  });

  test("still writes a value that does not serialize", () => {
    const lines: string[] = [];
    const logger = createMcpSdkLogger({
      write: (text) => {
        lines.push(text);
      },
    });
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;

    logger.warn?.("[mcp-sdk] value", cyclic, undefined);

    expect(lines).toEqual([
      "stella: [mcp-sdk] value [object Object] undefined\n",
    ]);
  });
});
