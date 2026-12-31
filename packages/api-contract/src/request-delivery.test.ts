import { expect, test } from "bun:test";

import {
  checkpointNeverStored,
  mayHaveReachedServer,
  STORAGE_FULL_CODE,
} from "./request-delivery";

test("a repeated save was never stored only where its content is refused", () => {
  for (const [status, code, neverStored] of [
    [undefined, undefined, false],
    [400, undefined, true],
    [401, undefined, false],
    [409, undefined, false],
    [413, undefined, true],
    [413, null, true],
    [413, STORAGE_FULL_CODE, false],
    [422, undefined, true],
    [500, undefined, false],
  ] as const) {
    expect({
      status,
      code,
      neverStored: checkpointNeverStored({ status, code }),
    }).toEqual({ status, code, neverStored });
  }
});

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
