import { describe, expect, it } from "bun:test";

import { diffScalarPatch, pickDefined } from "./pick-defined";

describe("pickDefined", () => {
  it("picks only defined values for specified keys", () => {
    const obj = { name: "Ada", email: undefined, color: "blue" };
    const result = pickDefined(obj, ["name", "email", "color"]);
    expect(result).toEqual({ name: "Ada", color: "blue" });
  });

  it("returns empty object when all specified keys are undefined", () => {
    const obj = { a: undefined, b: undefined };
    const result = pickDefined(obj, ["a", "b"]);
    expect(result).toEqual({});
  });

  it("excludes keys not in the pick list", () => {
    const obj = { name: "Ada", secret: "leaked" };
    const result = pickDefined(obj, ["name"]);
    expect(result).toEqual({ name: "Ada" });
    expect("secret" in result).toBe(false);
  });

  it("preserves null values (only filters undefined)", () => {
    const obj = { name: "Ada", nickname: null };
    const result = pickDefined(obj, ["name", "nickname"]);
    expect(result).toEqual({ name: "Ada", nickname: null });
  });

  it("preserves falsy values (0, false, empty string)", () => {
    const obj = { count: 0, active: false, label: "" };
    const result = pickDefined(obj, ["count", "active", "label"]);
    expect(result).toEqual({ count: 0, active: false, label: "" });
  });
});

describe("diffScalarPatch", () => {
  it("omits unchanged fields, preserves explicit clears and converges after applying the patch", () => {
    const previous: {
      label: string;
      end: string | null;
      amount: number;
      enabled: boolean;
    } = { label: "Review", end: "2026-03-01", amount: 250, enabled: true };
    const patch = { label: "Review", end: null, amount: 0, enabled: false };
    const saved = { ...previous, ...patch };
    expect(diffScalarPatch(previous, { label: undefined })).toBeNull();
    expect(diffScalarPatch(previous, patch)).toEqual({
      end: { old: previous.end, new: null },
      amount: { old: 250, new: 0 },
      enabled: { old: true, new: false },
    });
    expect(diffScalarPatch(saved, patch)).toBeNull();
  });
});
