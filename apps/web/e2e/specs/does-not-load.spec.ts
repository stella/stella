import { expect, test } from "../helpers/test";
import { missing } from "../helpers/this-file-does-not-exist";

test("never runs", () => {
  expect(missing).toBe(true);
});
