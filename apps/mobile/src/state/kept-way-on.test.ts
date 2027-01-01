import { describe, expect, test } from "bun:test";

import { wayOnOf } from "./kept-way-on";

const tried = (region: boolean) => ({
  modelId: "model-1",
  // A fresh object each time, as one read from the phone is.
  modelClass: { provider: "one", outsideRegion: region, retainsData: false },
});
const withdrawn = {
  refusedAgain: false,
  status: "needs-model",
  triedModel: tried(false),
} as const;

describe("a recording whose model is no longer offered", () => {
  test("leads to another model while the same one is picked", () => {
    expect(wayOnOf(withdrawn, undefined)).toBe("model");
    expect(wayOnOf(withdrawn, tried(false))).toBe("model");
    const unknown = { modelId: "model-1", modelClass: null };
    expect(wayOnOf({ ...withdrawn, triedModel: unknown }, { ...unknown })).toBe(
      "model",
    );
  });

  test("is tried again once another is picked, or the same elsewhere", () => {
    expect(wayOnOf(withdrawn, { ...tried(false), modelId: "model-2" })).toBe(
      "retry",
    );
    expect(wayOnOf(withdrawn, tried(true))).toBe("retry");
    expect(wayOnOf(withdrawn, { ...tried(false), modelClass: null })).toBe(
      "retry",
    );
  });
});
