import { describe, expect, test } from "bun:test";

import {
  isNon2xxStatus,
  networkRequestLabel,
} from "../helpers/scenario-diagnostics";

describe("scenario network diagnostics", () => {
  test("records every status outside the successful range", () => {
    expect([199, 200, 299, 300, 500].filter(isNon2xxStatus)).toEqual([
      199, 300, 500,
    ]);
  });

  test("groups display and delivery requests by their file-content route", () => {
    for (const suffix of ["display-id", "delivery/download-id"]) {
      expect(
        networkRequestLabel(
          "GET",
          `https://api.example.test/v1/file-content/${suffix}`,
        ),
      ).toBe("GET https://api.example.test/v1/file-content");
    }
  });

  test("identifies a request without leaking its query or fragment", () => {
    expect(
      networkRequestLabel(
        "POST",
        "https://api.example.test/v1/uploads?token=secret#fragment",
      ),
    ).toBe("POST https://api.example.test/v1/uploads");
  });
});
