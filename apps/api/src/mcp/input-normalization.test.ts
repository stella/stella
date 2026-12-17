import { describe, expect, test } from "bun:test";

import {
  normalizeInputAtBoundary,
  normalizeObjectInputAtBoundary,
  withInputNotes,
} from "@/api/mcp/input-normalization";

describe("agent input dispatch normalization", () => {
  test("runs null omission before declared normalization", () => {
    const result = normalizeInputAtBoundary({
      access: "read",
      path: "body",
      schema: {
        type: "object",
        properties: {
          amount: { type: "number" },
          due: { type: "string", format: "date" },
        },
      },
      value: { amount: null, due: "1. 10. 2026" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ due: "2026-10-01" });
    }
  });

  test("keeps security control booleans exact", () => {
    expect(
      normalizeObjectInputAtBoundary({
        access: "write",
        exactProperties: ["confirm", "validate_only"],
        tool: {
          inputSchema: {
            type: "object",
            properties: {
              confirm: { type: "boolean" },
              enabled: { type: "boolean" },
              validate_only: { type: "boolean" },
            },
          },
        },
        value: {
          confirm: "yes",
          enabled: "yes",
          validate_only: "false",
        },
      }),
    ).toMatchObject({
      ok: true,
      value: {
        confirm: "yes",
        enabled: true,
        validate_only: "false",
      },
    });
  });

  test("omits optional nulls inside pattern-backed object values", () => {
    const result = normalizeInputAtBoundary({
      access: "read",
      schema: {
        type: "object",
        patternProperties: {
          "^row-": {
            type: "object",
            properties: {
              amount: { type: "number" },
              due: { type: "string", format: "date" },
            },
          },
        },
      },
      value: {
        "row-a": { amount: null, due: "1. 10. 2026" },
      },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ "row-a": { due: "2026-10-01" } });
    }
  });

  test("omits optional nulls inside the matching member of a discriminated union", () => {
    const member = (mode: string, extra: Record<string, unknown>) => ({
      type: "object",
      properties: {
        mode: { const: mode },
        note: { type: "string" },
        ...extra,
      },
      required: ["mode", ...Object.keys(extra)],
    });
    const result = normalizeInputAtBoundary({
      access: "read",
      schema: {
        type: "object",
        properties: {
          entries: {
            type: "array",
            items: {
              anyOf: [
                member("plain", {}),
                member("graded", { severity: { type: "string" } }),
              ],
            },
          },
        },
      },
      value: {
        entries: [
          { mode: "plain", note: null },
          { mode: "graded", note: null, severity: null },
        ],
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      // An optional null is an omission; a null in a field the matching member
      // requires is kept, so validation still reports it against that field.
      expect(result.value).toEqual({
        entries: [{ mode: "plain" }, { mode: "graded", severity: null }],
      });
    }
  });

  test("maps ambiguity to structured field issues and accepted formats", () => {
    expect(
      normalizeInputAtBoundary({
        access: "read",
        schema: {
          type: "object",
          properties: { due: { type: "string", format: "date" } },
        },
        value: { due: "01/02/2026" },
      }),
    ).toEqual({
      ok: false,
      issues: [
        {
          path: "due",
          message: '"01/02/2026" is not a calendar date.',
          reason: "ambiguous",
        },
      ],
      hint: 'due: That reads as 2026-02-01 with the day first, or 2026-01-02 with the month first. Send "2026-02-01" or "2026-01-02".',
    });
  });
});

describe("input repair note audience", () => {
  test("leaves an error result one envelope", () => {
    const failed = {
      content: [{ type: "text" as const, text: '{"error":{"code":"x"}}' }],
      isError: true,
    };
    expect(withInputNotes(failed, ['Read "Czechia" as "CZ".'])).toBe(failed);
  });

  test("deduplicates input notes and directs their text only to the agent", () => {
    const result = withInputNotes(
      { content: [{ type: "text", text: "search results" }] },
      ['Read "Czechia" as "CZ".', 'Read "Czechia" as "CZ".'],
    );
    expect(result.content).toEqual([
      { type: "text", text: "search results" },
      {
        type: "text",
        text: 'Input read: Read "Czechia" as "CZ".',
        annotations: { audience: ["assistant"] },
      },
    ]);
  });
});
