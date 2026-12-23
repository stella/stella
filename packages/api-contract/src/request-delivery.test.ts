import { expect, test } from "bun:test";

import { mayHaveReachedServer } from "./request-delivery";

test("a failed request did nothing only where the server refused it", () => {
  for (const [status, mayHave] of [
    [undefined, true],
    [0, true],
    [200, true],
    [400, false],
    [404, false],
    [408, true],
    [409, false],
    [429, false],
    [499, false],
    [500, true],
    [504, true],
  ] as const) {
    expect({ status, mayHave: mayHaveReachedServer(status) }).toEqual({
      status,
      mayHave,
    });
  }
});
